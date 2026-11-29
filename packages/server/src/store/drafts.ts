/**
 * Row-native draft operations of the Store: reads, edits, the search index, and the start-up path
 * rebase and search backfill.
 *
 * Python reloads the whole database for each call (`load_meta`) and rewrites it (`_write_all`).
 * Here each call reads and writes only the rows it needs. The `drafts.doc` JSON stays the exact
 * Python document (without `versions`), so a Python `Store` can open the same file.
 */
import { Effect } from "effect";
import { join } from "node:path";
import { validateHtml } from "@pressbed/core/html-validator";
import {
  MAX_BULK_DRAFTS,
  MAX_TAGS_PER_DRAFT,
  TAG_RE,
  pagePathProblem,
  slugProblem,
} from "@pressbed/core/schemas";
import { pyStrip } from "@pressbed/ui/py";
import type { Db, Param } from "./db.ts";
import { InvalidInput, NotFoundError, StorageError } from "./errors.ts";
import {
  draftRoot,
  isRegularFile,
  listLegacyVersionFiles,
  mtimeMillis,
  pathExists,
  readLegacyVersion,
  readPageObject,
  readSearchFile,
  verifyRebaseObject,
} from "./files.ts";
import { extractPagesText } from "./search-text.ts";
import type { Doc } from "./util.ts";
import {
  asArray,
  asDoc,
  asInt,
  asString,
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
  readonly draftsDir: string;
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
  return value === undefined ? "local" : (asString(value) ?? "");
};

export const draftIdOf = (draft: Doc): string => asString(draft["draftId"]) ?? "";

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
    let changed = false;
    for (const tag of wanted) {
      if (!stored.has(tag)) {
        yield* db.run("INSERT INTO draft_tags (draft_id, tag) VALUES (?, ?)", [draftId, tag]);
        changed = true;
      }
    }
    for (const tag of stored) {
      if (!wanted.has(tag)) {
        yield* db.run("DELETE FROM draft_tags WHERE draft_id = ? AND tag = ?", [draftId, tag]);
        changed = true;
      }
    }
    return changed;
  });

// --- Rows ---------------------------------------------------------------------------------------

const DRAFT_COLUMNS =
  "draft_id, account_id, slug, title, latest_version, created_at, updated_at, deleted_at," +
  " disabled_at, favorited_at, archived_at, doc";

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
    docJson(stored),
  ];
  return db
    .run(
      `INSERT INTO drafts (${DRAFT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` +
        " ON CONFLICT (draft_id) DO UPDATE SET account_id = excluded.account_id," +
        " slug = excluded.slug, title = excluded.title, latest_version = excluded.latest_version," +
        " created_at = excluded.created_at, updated_at = excluded.updated_at," +
        " deleted_at = excluded.deleted_at, disabled_at = excluded.disabled_at," +
        " favorited_at = excluded.favorited_at, archived_at = excluded.archived_at," +
        " doc = excluded.doc",
      params,
    )
    .pipe(Effect.asVoid);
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
    .pipe(Effect.asVoid);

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
    const found = new Map<number, Doc>();
    for (const row of rows) {
      found.set(
        Number(row.version_number),
        yield* parseDoc(row.doc, "version record").pipe(Effect.mapError(malformed)),
      );
    }
    return found;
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
    if (row === undefined) {
      return undefined;
    }
    return yield* parseDoc(row.doc, "version record").pipe(Effect.mapError(malformed));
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
    const files = yield* listLegacyVersionFiles(join(ctx.draftsDir, draftIdOf(draft)));
    for (const file of files) {
      if (file.number > latest || records.has(file.number)) {
        continue;
      }
      const doc = yield* readLegacyVersion(ctx.draftsDir, file.path);
      const mtime = yield* mtimeMillis(file.path);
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

/** A draft by exact id, lower-cased id, or live slug (`_resolve_ref`). Deleted drafts are included. */
export const resolveDraft = (db: Db, ref: string): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const exact = yield* selectDraft(db, "draft_id = ?", [ref]);
    if (exact !== undefined) {
      return exact;
    }
    const lowered = ref.toLowerCase();
    const byId = yield* selectDraft(db, "draft_id = ?", [lowered]);
    if (byId !== undefined) {
      return byId;
    }
    return yield* selectDraft(db, "deleted_at IS NULL AND slug = ?", [lowered]);
  });

/** The live draft that owns this slug, or `undefined` (`_find_by_slug`). */
export const findBySlug = (db: Db, slug: string): Effect.Effect<Doc | undefined, StorageError> =>
  selectDraft(db, "deleted_at IS NULL AND slug = ?", [slug]);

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
    const draft = yield* resolveDraft(db, ref);
    if (draft === undefined || truthy(draft["deletedAt"]) || accountOf(draft) !== accountId) {
      return yield* notFound();
    }
    return draft;
  });

// --- Public forms -------------------------------------------------------------------------------

const trimSlash = (base: string): string => base.replace(/\/+$/u, "");

/** `Store.public_draft`. */
export const publicDraft = (draft: Doc, baseUrl: string, versionCount: number): Doc => {
  const base = trimSlash(baseUrl);
  const draftId = draftIdOf(draft);
  const slug = truthy(draft["slug"]) ? asString(draft["slug"]) : undefined;
  const publicUrl = `${base}/d/${slug ?? draftId}`;
  const pick = (key: string): unknown => draft[key] ?? null;
  return {
    draftId: pick("draftId"),
    slug: pick("slug"),
    title: pick("title"),
    description: pick("description"),
    repoHost: pick("repoHost"),
    repoOrg: pick("repoOrg"),
    repoName: pick("repoName"),
    latestVersionNumber: pick("latestVersionNumber"),
    createdAt: pick("createdAt"),
    updatedAt: pick("updatedAt"),
    disabledReason: pick("disabledReason"),
    favoritedAt: pick("favoritedAt"),
    archivedAt: pick("archivedAt"),
    workspace: pick("workspace"),
    visibility: pick("visibility"),
    accountId: pick("accountId"),
    favorite: truthy(draft["favoritedAt"]),
    archived: truthy(draft["archivedAt"]),
    tags: [...asStringArray(draft["tags"])],
    versionCount,
    latestVersionAt: pick("updatedAt"),
    disabled: truthy(draft["disabledAt"]),
    publicUrl,
    rawUrl: `${publicUrl}/raw`,
    shareUrl: `${publicUrl}/share`,
    versionBaseUrl: `${base}/d/${draftId}`,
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
const COUNT_SQL = "(SELECT COUNT(*) FROM draft_versions v WHERE v.draft_id = d.draft_id)";

/** Owned live drafts, favorites first, then newest first (`list_drafts`). */
export const listDrafts = (
  ctx: DraftsCtx,
  accountId: string,
  baseUrl: string,
  includeArchived = false,
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* ctx.db.all<CountedRow>(
      `SELECT d.doc, ${COUNT_SQL} AS versions FROM drafts d` +
        " WHERE COALESCE(d.account_id, 'local') = ? AND d.deleted_at IS NULL" +
        (includeArchived ? "" : " AND d.archived_at IS NULL") +
        LIVE_ORDER,
      [accountId],
    );
    const result: Array<Doc> = [];
    for (const row of rows) {
      const draft = yield* decodeDraft(row.doc);
      const count = yield* versionCountOf(ctx, draft, Number(row.versions));
      result.push(publicDraft(draft, baseUrl, count));
    }
    return result;
  });

export interface CountedDraft {
  readonly draft: Doc;
  /** Row count, or `null` when the rows do not cover the latest version. */
  readonly count: number | null;
}

/** Live, enabled drafts of other accounts, in insertion order (`foreign_live_drafts`). */
export const foreignLiveDrafts = (
  db: Db,
  accountId: string,
): Effect.Effect<Array<CountedDraft>, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* db.all<CountedRow>(
      `SELECT d.doc, ${COUNT_SQL} AS versions FROM drafts d` +
        " WHERE COALESCE(d.account_id, 'local') <> ? AND d.deleted_at IS NULL" +
        " AND d.disabled_at IS NULL ORDER BY d.rowid",
      [accountId],
    );
    const result: Array<CountedDraft> = [];
    for (const row of rows) {
      const draft = yield* decodeDraft(row.doc);
      result.push({ draft, count: rowVersionCount(draft, Number(row.versions)) });
    }
    return result;
  });

const detailOf = (ctx: DraftsCtx, draft: Doc, baseUrl: string) =>
  Effect.gen(function* () {
    const rows = yield* versionRows(ctx.db, draftIdOf(draft));
    const records = yield* versionRecords(ctx, draft, rows);
    const versions = [...records.values()].sort(
      (a, b) => (asInt(b["versionNumber"]) ?? 0) - (asInt(a["versionNumber"]) ?? 0),
    );
    return { ok: true, draft: publicDraft(draft, baseUrl, records.size), versions } as Doc;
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
}

const MISSING_PAGE = "Recorded draft page is unavailable.";

/** Resolve one page of a draft (`get_page`). `undefined` means not found, disabled or deleted. */
export const getPage = (
  ctx: DraftsCtx,
  ref: string,
  version: number | null,
  pagePath: string,
): Effect.Effect<PageRead | undefined, StorageError> =>
  Effect.gen(function* () {
    const draft = yield* resolveDraft(ctx.db, ref);
    if (draft === undefined || truthy(draft["deletedAt"]) || truthy(draft["disabledAt"])) {
      return undefined;
    }
    const draftId = draftIdOf(draft);
    const latest = asInt(draft["latestVersionNumber"]);
    if (latest === undefined) {
      return yield* malformed();
    }
    const target = version ?? latest;
    const record = yield* versionRow(ctx.db, draftId, target);
    const authenticated = accountOf(draft) !== "anonymous";
    const pageCount = asInt(record?.["pageCount"]) ?? 0;
    const multiPage =
      record !== undefined && (pageCount === 0 ? 1 : pageCount) > 1 && truthy(record["pages"]);
    if (pagePath === "" || pagePath === "index.html") {
      let doc: string;
      if (target === latest) {
        doc = yield* readPageObject(
          ctx.draftsDir,
          asString(draft["currentObject"]) ?? "",
          asString(draft["fileSha256"]) ?? "",
        );
      } else {
        const path = join(ctx.draftsDir, draftId, `v${target}.html`);
        if (!(yield* pathExists(path))) {
          return undefined;
        }
        doc =
          record === undefined
            ? yield* readLegacyVersion(ctx.draftsDir, path)
            : yield* readPageObject(ctx.draftsDir, path, asString(record["fileSha256"]) ?? "");
      }
      const allow = record !== undefined && truthy(record["allowInlineScript"]);
      return {
        draft,
        version: target,
        doc,
        allowScripts: allow && authenticated,
        redirect: null,
        record,
      };
    }
    if (!multiPage || record === undefined) {
      return undefined;
    }
    const byPath = new Map<string, Doc>();
    for (const item of asArray(record["pages"])) {
      const page = asDoc(item);
      const path = asString(page?.["path"]);
      if (page !== undefined && path !== undefined) {
        byPath.set(path, page);
      }
    }
    const candidates = pagePath.endsWith("/")
      ? [`${pagePath}index.html`]
      : pagePath.endsWith(".html")
        ? [pagePath]
        : [`${pagePath}.html`, `${pagePath}/index.html`];
    const matchedPath = candidates.find((candidate) => byPath.has(candidate));
    const matched = matchedPath === undefined ? undefined : byPath.get(matchedPath);
    if (matchedPath === undefined || matched === undefined) {
      return undefined;
    }
    if (matchedPath === `${pagePath}/index.html`) {
      return { draft, version: target, doc: null, allowScripts: false, redirect: "slash", record };
    }
    const path =
      matchedPath === "index.html"
        ? join(ctx.draftsDir, draftId, `v${target}.html`)
        : join(ctx.draftsDir, draftId, `v${target}`, matchedPath);
    if (!(yield* pathExists(path))) {
      return yield* new StorageError({ message: MISSING_PAGE });
    }
    const doc = yield* readPageObject(ctx.draftsDir, path, asString(matched["fileSha256"]) ?? "");
    return {
      draft,
      version: target,
      doc,
      allowScripts: truthy(matched["allowInlineScript"]) && authenticated,
      redirect: null,
      record,
    };
  });

/** Every page of the latest version, `index.html` first (`get_source`). */
export const getSource = (
  ctx: DraftsCtx,
  ref: string,
  accountId: string | null,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const draft = yield* resolveDraft(ctx.db, ref);
    if (draft === undefined || truthy(draft["deletedAt"]) || truthy(draft["disabledAt"])) {
      return undefined;
    }
    const draftId = draftIdOf(draft);
    const latest = asInt(draft["latestVersionNumber"]);
    if (latest === undefined) {
      return yield* malformed();
    }
    const record = yield* versionRow(ctx.db, draftId, latest);
    const specs: Array<{ readonly path: string; readonly file: string; readonly sha: string }> = [
      {
        path: "index.html",
        file: asString(draft["currentObject"]) ?? "",
        sha: asString(draft["fileSha256"]) ?? "",
      },
    ];
    const items = asArray(record?.["pages"])
      .flatMap((item) => {
        const page = asDoc(item);
        const path = asString(page?.["path"]);
        return page === undefined || path === undefined ? [] : [{ path, page }];
      })
      .sort((a, b) => compareText(a.path, b.path));
    for (const item of items) {
      if (item.path !== "index.html") {
        specs.push({
          path: item.path,
          file: join(ctx.draftsDir, draftId, `v${latest}`, item.path),
          sha: asString(item.page["fileSha256"]) ?? "",
        });
      }
    }
    const pages: Array<Doc> = [];
    for (const spec of specs) {
      pages.push({
        path: spec.path,
        html: yield* readPageObject(ctx.draftsDir, spec.file, spec.sha),
      });
    }
    return {
      ok: true,
      draftId,
      slug: draft["slug"] ?? null,
      title: draft["title"],
      versionNumber: latest,
      owned: accountId !== null && accountId !== "" && accountOf(draft) === accountId,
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
    const problem = slugProblem(slug);
    if (problem !== undefined) {
      return { slug, status: "unavailable", message: problem };
    }
    if (yield* draftIdTaken(db, slug)) {
      return {
        slug,
        status: "unavailable",
        message: `The custom URL "${slug}" conflicts with an existing draft ID.`,
      };
    }
    const existing = yield* findBySlug(db, slug);
    if (existing === undefined) {
      return { slug, status: "available" };
    }
    if (accountOf(existing) === accountId) {
      return { slug, status: "yours" };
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
          "SELECT draft_id, doc FROM drafts WHERE deleted_at IS NULL" +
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
          "UPDATE drafts SET doc = ?, favorited_at = ?, archived_at = ? WHERE draft_id = ?",
          [
            docJson(doc),
            textOrNull(doc["favoritedAt"]),
            textOrNull(doc["archivedAt"]),
            row.draft_id,
          ],
        );
        yield* syncDraftTags(ctx.db, row.draft_id, asStringArray(doc["tags"]));
        let count: number | null = null;
        if (counts) {
          const total = yield* ctx.db.get<{ readonly n: number | bigint }>(
            "SELECT COUNT(*) AS n FROM draft_versions WHERE draft_id = ?",
            [row.draft_id],
          );
          count = rowVersionCount(doc, Number(total?.n ?? 0));
        }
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
    }
  });

const stampField = (doc: Doc, key: string, on: boolean, stamp: string): Doc => ({
  ...doc,
  [key]: on ? orElse(doc[key], stamp) : null,
});

export const setFavorite = (ctx: DraftsCtx, accountId: string, ref: string, favorite: boolean) =>
  Effect.map(
    editDrafts(ctx, accountId, [ref], (doc, stamp) =>
      Effect.succeed(stampField(doc, "favoritedAt", favorite, stamp)),
    ),
    (edited) => draftIdOf(edited[0]?.doc ?? {}),
  );

export const setArchived = (ctx: DraftsCtx, accountId: string, ref: string, archived: boolean) =>
  Effect.map(
    editDrafts(ctx, accountId, [ref], (doc, stamp) =>
      Effect.succeed(stampField(doc, "archivedAt", archived, stamp)),
    ),
    (edited) => draftIdOf(edited[0]?.doc ?? {}),
  );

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
          if (patch.favorite !== null && patch.favorite !== undefined) {
            next = stampField(next, "favoritedAt", patch.favorite, stamp);
          }
          if (patch.archived !== null && patch.archived !== undefined) {
            next = stampField(next, "archivedAt", patch.archived, stamp);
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

export const BULK_ACTIONS = [
  "favorite",
  "unfavorite",
  "archive",
  "unarchive",
  "add_tag",
  "remove_tag",
] as const;

/** Apply one action to up to 200 owned drafts in one transaction (`bulk_update`). */
export const bulkUpdate = (
  ctx: DraftsCtx,
  accountId: string,
  draftIds: ReadonlyArray<string>,
  action: string,
  tag: unknown,
) =>
  Effect.gen(function* () {
    if (!BULK_ACTIONS.some((known) => known === action)) {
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
    let wanted = "";
    if (action === "add_tag" || action === "remove_tag") {
      const tags =
        typeof tag === "string"
          ? yield* normalizeTagList([tag]).pipe(Effect.orElseSucceed(() => [] as Array<string>))
          : [];
      const first = tags[0];
      if (first === undefined) {
        return yield* new InvalidInput({ message: "Send one valid tag." });
      }
      wanted = first;
    }
    const edited = yield* editDrafts(ctx, accountId, draftIds, (doc, stamp) => {
      if (action === "favorite") {
        return Effect.succeed({ ...doc, favoritedAt: orElse(doc["favoritedAt"], stamp) });
      }
      if (action === "unfavorite") {
        return Effect.succeed({ ...doc, favoritedAt: null });
      }
      if (action === "archive") {
        return Effect.succeed({ ...doc, archivedAt: orElse(doc["archivedAt"], stamp) });
      }
      if (action === "unarchive") {
        return Effect.succeed({ ...doc, archivedAt: null });
      }
      if (action === "add_tag") {
        return Effect.map(normalizeTagList([...asStringArray(doc["tags"]), wanted]), (tags) => ({
          ...doc,
          tags,
        }));
      }
      return Effect.succeed({
        ...doc,
        tags: asStringArray(doc["tags"]).filter((item) => item !== wanted),
      });
    });
    return edited.map(({ doc }): Doc => ({
      draftId: doc["draftId"],
      favorite: truthy(doc["favoritedAt"]),
      archived: truthy(doc["archivedAt"]),
      tags: [...asStringArray(doc["tags"])],
    }));
  });

/** The ids of owned live drafts that have at least one sharing grant (`granted_draft_ids`). */
export const grantedDraftIds = (
  db: Db,
  accountId: string,
): Effect.Effect<Set<string>, StorageError> =>
  Effect.map(
    db.all<{ readonly draft_id: string }>(
      "SELECT DISTINCT g.draft_id FROM draft_grants g JOIN drafts d ON d.draft_id = g.draft_id" +
        " WHERE COALESCE(d.account_id, 'local') = ? AND d.deleted_at IS NULL",
      [accountId],
    ),
    (rows) => new Set(rows.map((row) => row.draft_id)),
  );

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
      let next: Doc;
      if (action === "delete") {
        next = { ...draft, deletedAt: stamp };
        delete next["tags"];
        const oldSlug = asString(draft["slug"]);
        if (truthy(draft["slug"]) && oldSlug !== undefined) {
          next["slug"] = null;
          const url = asString(draft["publicUrl"]) ?? "";
          if (url.endsWith(`/d/${oldSlug}`)) {
            next["publicUrl"] = url.slice(0, url.length - oldSlug.length) + draftIdOf(draft);
          }
        }
      } else if (action === "disable") {
        next = {
          ...draft,
          disabledAt: stamp,
          disabledReason: cleanText(reason, 1000) ?? "Disabled by owner.",
        };
      } else if (action === "enable") {
        next = { ...draft, disabledAt: null, disabledReason: null };
      } else {
        return yield* new InvalidInput({ message: "Unknown draft action." });
      }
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

const textField = (value: unknown): string => (typeof value === "string" ? value : "");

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
        ftsText(textField(draft["title"])),
        ftsText(textField(draft["slug"])),
        ftsText(textField(draft["description"])),
        asStringArray(draft["tags"]).join(" "),
        ftsText(body),
      ],
    );
  });

/** The text of every page of the latest version for the index (`_read_search_body`). */
export const readSearchBody = (
  draftsDir: string,
  draft: Doc,
  pagePaths: ReadonlyArray<string>,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const root = yield* draftRoot(draftsDir, draftIdOf(draft));
    if (root === undefined) {
      return "";
    }
    const sources = [asString(draft["currentObject"]) ?? ""];
    const latest = asInt(draft["latestVersionNumber"]);
    for (const pagePath of [...pagePaths].sort(compareText)) {
      if (
        pagePath !== "index.html" &&
        latest !== undefined &&
        latest > 0 &&
        pagePathProblem(pagePath) === undefined
      ) {
        sources.push(join(root, `v${latest}`, pagePath));
      }
    }
    const texts: Array<string> = [];
    for (const source of sources) {
      texts.push(yield* readSearchFile(source, root));
    }
    return extractPagesText(texts);
  });

const BACKFILL_BATCH = 100;

/** Index live drafts that have no search row; drop rows of drafts that are gone. */
export const backfillSearch = (ctx: DraftsCtx): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const stale = yield* ctx.db.all<{ readonly draft_id: string }>(
      "SELECT draft_id FROM draft_search WHERE draft_id NOT IN" +
        " (SELECT draft_id FROM drafts WHERE deleted_at IS NULL)",
    );
    if (stale.length > 0) {
      yield* ctx.db.tx(
        Effect.forEach(stale, (row) =>
          ctx.db.run("DELETE FROM draft_search WHERE draft_id = ?", [row.draft_id]),
        ),
      );
    }
    const missing = yield* ctx.db.all<DraftRow>(
      "SELECT draft_id, doc FROM drafts WHERE deleted_at IS NULL AND draft_id NOT IN" +
        " (SELECT draft_id FROM draft_search) ORDER BY rowid",
    );
    for (let start = 0; start < missing.length; start += BACKFILL_BATCH) {
      const batch: Array<{ readonly draft: Doc; readonly body: string }> = [];
      for (const row of missing.slice(start, start + BACKFILL_BATCH)) {
        const draft = yield* decodeDraft(row.doc);
        const latest = asInt(draft["latestVersionNumber"]);
        const record =
          latest === undefined ? undefined : yield* versionRow(ctx.db, row.draft_id, latest);
        const paths = asArray(record?.["pages"]).flatMap((item) => {
          const path = asString(asDoc(item)?.["path"]);
          return path === undefined ? [] : [path];
        });
        batch.push({ draft, body: yield* readSearchBody(ctx.draftsDir, draft, paths) });
      }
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
      "SELECT draft_id, doc FROM drafts WHERE latest_version >= 1" +
        " AND COALESCE(json_extract(doc, '$.currentObject'), '') <>" +
        " (? || '/' || draft_id || '/v' || latest_version || '.html') ORDER BY rowid",
      [ctx.draftsDir],
    );
    const changes: Array<Doc> = [];
    for (const row of rows) {
      const draft = yield* decodeDraft(row.doc);
      const latest = asInt(draft["latestVersionNumber"]);
      if (latest === undefined || latest < 1) {
        continue;
      }
      const canonical = join(ctx.draftsDir, row.draft_id, `v${latest}.html`);
      if (draft["currentObject"] === canonical) {
        continue;
      }
      yield* verifyRebaseObject(
        ctx.draftsDir,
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

/** True when `path` is a regular file (re-exported for the Store's readiness probe). */
export const regularFile = isRegularFile;
