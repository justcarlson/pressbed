/**
 * Active sites: a draft of `kind = 'site'` whose version names many blobs, one per path.
 *
 * A manifest commit is one transaction under the write lock. It needs every blob in the store, so
 * a site never goes live with a hole. The rows are `draft_assets` (one per path). The reference
 * count of a blob is the number of `drafts`, `draft_assets` and `draft_derivatives` rows that name
 * it, and a recount after the insert keeps it right when two paths share a blob.
 */
import { Clock, Effect } from "effect";
import { slugProblem } from "@pressbed/core/schemas";
import { availableBlob, refreshRefCount } from "./assets.ts";
import { blobKey, isSha256 } from "./blob-store.ts";
import {
  draftIdOf,
  draftIdTaken,
  findBySlug,
  insertVersionRow,
  normalizeTagList,
  resolveDraft,
  saveDraftRow,
  syncTagRows,
  trimSlash,
} from "./drafts.ts";
import type { DraftsCtx } from "./drafts.ts";
import { toSeconds } from "./content.ts";
import { setDraftHero, siteEntryHtml, writeSiteHero } from "./hero-index.ts";
import { readZipNames } from "./zip-names.ts";
import { ConflictError, InvalidInput, StorageError } from "./errors.ts";
import type { StoreError } from "./errors.ts";
import { enqueueJobs, indexNames, stepsFor } from "./ingest-queue.ts";
import type { GrantInput } from "./upsert.ts";
import type { Doc } from "./util.ts";
import { asDoc, cleanText, isoFromMillis, newId, parseJsonOr, textOrNull, truthy } from "./util.ts";

/** The most files in one site. */
export const MAX_SITE_FILES = 10_000;
const MAX_PATH_BYTES = 1024;
export const DEFAULT_SITE_ENTRY = "index.html";

const invalid = (message: string): Effect.Effect<never, InvalidInput> =>
  Effect.fail(new InvalidInput({ message }));

const hasControl = (text: string): boolean =>
  [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

/** Why a manifest path is unsafe, or `undefined` for a clean relative path. */
export const sitePathProblem = (path: string): string | undefined => {
  if (path === "") {
    return "A site path must not be empty.";
  }
  if (new TextEncoder().encode(path).length > MAX_PATH_BYTES) {
    return `A site path must be at most ${MAX_PATH_BYTES} bytes.`;
  }
  if (path.startsWith("/")) {
    return `Site path "${path}" must be relative.`;
  }
  if (hasControl(path) || path.includes("\\")) {
    return `Site path "${path}" has a control character or a backslash.`;
  }
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return `Site path "${path}" has an empty, "." or ".." part.`;
  }
  return undefined;
};

const TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  xhtml: "application/xhtml+xml",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  map: "application/json",
  webmanifest: "application/manifest+json",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  wasm: "application/wasm",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  pdf: "application/pdf",
};

/** The type that a path serves as, from its extension. `undefined` for an unknown one. */
export const siteTypeOf = (path: string): string | undefined => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? undefined : TYPES[name.slice(dot + 1).toLowerCase()];
};

export interface SiteEntry {
  readonly path: string;
  readonly sha256: string;
}

export interface SiteInput {
  readonly isolated?: boolean;
  readonly accountId: string;
  readonly entries: ReadonlyArray<SiteEntry>;
  /** The page that `/s/<token>/` serves. Default `index.html`. */
  readonly entry?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly slug?: string | null | undefined;
  readonly tags?: unknown;
  readonly workspace?: string | null | undefined;
  readonly defaultWorkspace?: string | null | undefined;
  readonly visibility?: string | null | undefined;
  readonly grants?: ReadonlyArray<GrantInput> | null | undefined;
  /** Unix seconds. */
  readonly expiresAt?: number | null | undefined;
  readonly agent?: string | null | undefined;
  readonly source?: string | null | undefined;
  readonly baseUrl: string;
}

export interface SiteCommit {
  readonly draft: Doc | undefined;
  /** Blobs the manifest names and the store lacks. */
  readonly missing: ReadonlyArray<string>;
  readonly fileCount: number;
}

interface StoredBlob {
  readonly size_bytes: number | bigint;
  readonly mime_type: string | null;
}

/** Check the shape of a manifest: paths, duplicates, hashes, size and the entry page. */
const checkManifest = (input: SiteInput): Effect.Effect<string, InvalidInput> =>
  Effect.gen(function* () {
    if (input.entries.length === 0 || input.entries.length > MAX_SITE_FILES) {
      return yield* invalid(`A site needs 1 to ${MAX_SITE_FILES} files.`);
    }
    const seen = new Set<string>();
    for (const entry of input.entries) {
      const problem = sitePathProblem(entry.path);
      if (problem !== undefined) {
        return yield* invalid(problem);
      }
      if (!isSha256(entry.sha256)) {
        return yield* invalid(`Site path "${entry.path}" needs a 64 character lower-case sha256.`);
      }
      if (seen.has(entry.path)) {
        return yield* invalid(`Site path "${entry.path}" appears twice.`);
      }
      seen.add(entry.path);
    }
    const entryPath = input.entry ?? DEFAULT_SITE_ENTRY;
    if (sitePathProblem(entryPath) !== undefined || !seen.has(entryPath)) {
      return yield* invalid(`The site needs its entry page "${entryPath}".`);
    }
    return entryPath;
  });

/**
 * Commit a site: validate the manifest, check that every blob is stored, then insert the draft, its
 * version and its asset rows in one transaction. A blob the store lacks is reported in `missing`,
 * and nothing is written.
 */
export const commitSite = (
  ctx: DraftsCtx,
  input: SiteInput,
): Effect.Effect<SiteCommit, StoreError> =>
  ctx.writeLock.withPermit(
    Effect.gen(function* () {
      const entryPath = yield* checkManifest(input);
      const slug = input.slug ?? null;
      if (slug !== null) {
        const problem = slugProblem(slug);
        if (problem !== undefined) {
          return yield* invalid(problem);
        }
      }
      const tags = yield* normalizeTagList(input.tags);
      const stored = new Map<string, StoredBlob>();
      const missing: Array<string> = [];
      for (const sha256 of new Set(input.entries.map((entry) => entry.sha256))) {
        const row = yield* availableBlob(
          ctx.db,
          sha256,
          input.isolated ? input.accountId : undefined,
        );
        if (row === undefined || (yield* ctx.blobs.head(blobKey(sha256))) === undefined) {
          missing.push(sha256);
        } else {
          stored.set(sha256, row);
        }
      }
      if (missing.length > 0) {
        return { draft: undefined, missing, fileCount: input.entries.length };
      }
      const rows = input.entries.map((entry) => {
        const blob = stored.get(entry.sha256);
        return {
          path: entry.path,
          sha256: entry.sha256,
          sizeBytes: Number(blob?.size_bytes ?? 0),
          mimeType: siteTypeOf(entry.path) ?? blob?.mime_type ?? "application/octet-stream",
        };
      });
      const sizeBytes = rows.reduce((sum, row) => sum + row.sizeBytes, 0);
      const nowMs = yield* Clock.currentTimeMillis;
      const stamp = isoFromMillis(nowMs);
      const base = trimSlash(input.baseUrl);
      // The entry page is read before the transaction: blob I/O stays out of it.
      const entryHtml = yield* siteEntryHtml(
        ctx.blobs,
        rows.find((row) => row.path === entryPath)?.sha256,
      );
      return yield* ctx.db.tx(
        Effect.gen(function* () {
          if (slug !== null) {
            if (yield* draftIdTaken(ctx.db, slug)) {
              return yield* new ConflictError({
                message: `The custom URL "${slug}" conflicts with an existing draft ID.`,
              });
            }
            if ((yield* findBySlug(ctx.db, slug)) !== undefined) {
              return yield* new ConflictError({
                message: `The custom URL "${slug}" is taken.`,
                code: "slug_taken",
              });
            }
          }
          let draftId = newId();
          while (
            (yield* draftIdTaken(ctx.db, draftId)) ||
            (yield* findBySlug(ctx.db, draftId)) !== undefined
          ) {
            draftId = newId();
          }
          const workspace = input.workspace ?? input.defaultWorkspace ?? null;
          const doc: Doc = {
            draftId,
            slug,
            title: cleanText(input.title) ?? slug ?? draftId,
            filename: null,
            latestVersionNumber: 1,
            createdAt: stamp,
            updatedAt: stamp,
            publicUrl: `${base}/f/${slug ?? draftId}`,
            accountId: input.accountId,
            description: cleanText(input.description, 1000) ?? null,
            kind: "site",
            mimeType: null,
            sizeBytes,
            sha256: null,
            fileSha256: null,
            fileCount: rows.length,
            entry: entryPath,
            tags,
            ...(workspace === null ? {} : { workspace }),
            ...(input.visibility === null || input.visibility === undefined
              ? {}
              : { visibility: input.visibility }),
            ...(input.expiresAt === null || input.expiresAt === undefined
              ? {}
              : { expiresAt: isoFromMillis(input.expiresAt * 1000) }),
          };
          yield* saveDraftRow(ctx.db, doc);
          yield* ctx.db.run(
            "UPDATE drafts SET kind = 'site', mime_type = NULL, size_bytes = ?, sha256 = NULL," +
              " provenance_agent = ?, provenance_source = ?, expires_at = ? WHERE draft_id = ?",
            [
              sizeBytes,
              textOrNull(cleanText(input.agent, 200)),
              textOrNull(cleanText(input.source, 64)),
              input.expiresAt ?? null,
              draftId,
            ],
          );
          yield* insertVersionRow(ctx.db, draftId, 1, {
            versionId: newId(),
            versionNumber: 1,
            createdAt: stamp,
            fileSize: sizeBytes,
            fileSha256: null,
            contentHash: null,
            filename: null,
            pageCount: 0,
            fileCount: rows.length,
            eventType: "draft.created",
          });
          yield* syncTagRows(ctx.db, draftId, tags);
          yield* Effect.forEach(
            rows,
            (row) =>
              ctx.db.run(
                "INSERT INTO draft_assets (draft_id, version, rel_path, sha256, size_bytes," +
                  " mime_type) VALUES (?, 1, ?, ?, ?, ?)",
                [draftId, row.path, row.sha256, row.sizeBytes, row.mimeType],
              ),
            { discard: true },
          );
          yield* Effect.forEach(stored.keys(), (sha256) => refreshRefCount(ctx.db, sha256), {
            discard: true,
          });
          // The hero of the entry page. A site image becomes a `hero` derivative of the same blob.
          if (entryHtml !== undefined) {
            const hero = yield* writeSiteHero(
              ctx.db,
              draftId,
              1,
              entryHtml,
              entryPath,
              rows,
              "site:1",
            );
            yield* setDraftHero(ctx.db, draftId, hero);
          }
          yield* indexNames(
            ctx.db,
            draftId,
            [String(doc["title"]), ...rows.map((row) => row.path)],
            cleanText(input.agent, 200),
          );
          yield* enqueueJobs(
            ctx.db,
            draftId,
            1,
            stepsFor({ kind: "site", mimeType: null, filename: null }),
            toSeconds(nowMs),
          );
          yield* Effect.forEach(
            input.grants ?? [],
            (grant) =>
              ctx.db.run(
                "INSERT INTO draft_grants (draft_id, principal_type, principal_value, role," +
                  " granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?)" +
                  " ON CONFLICT (draft_id, principal_type, principal_value)" +
                  " DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by",
                [
                  draftId,
                  grant.type,
                  grant.value.toLowerCase(),
                  grant.role,
                  input.accountId,
                  stamp,
                ],
              ),
            { discard: true },
          );
          return { draft: doc, missing: [], fileCount: rows.length };
        }),
      );
    }),
  );

export interface SiteFile {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mimeType: string | null;
}

export interface SiteFilePage {
  readonly total: number;
  readonly files: ReadonlyArray<SiteFile>;
}

interface AssetRow {
  readonly rel_path: string;
  readonly sha256: string;
  readonly size_bytes: number | bigint;
  readonly mime_type: string | null;
}

const fileOf = (row: AssetRow): SiteFile => ({
  path: row.rel_path,
  sha256: row.sha256,
  sizeBytes: Number(row.size_bytes),
  mimeType: row.mime_type,
});

/** One page of the files of a site version, in path order. */
export const listSiteFiles = (
  ctx: DraftsCtx,
  draftId: string,
  version: number,
  offset: number,
  limit: number,
): Effect.Effect<SiteFilePage, StorageError> =>
  Effect.gen(function* () {
    const count = yield* ctx.db.get<{ readonly total: number | bigint }>(
      "SELECT COUNT(*) AS total FROM draft_assets WHERE draft_id = ? AND version = ?",
      [draftId, version],
    );
    const rows = yield* ctx.db.all<AssetRow>(
      "SELECT rel_path, sha256, size_bytes, mime_type FROM draft_assets" +
        " WHERE draft_id = ? AND version = ? ORDER BY rel_path LIMIT ? OFFSET ?",
      [draftId, version, limit, offset],
    );
    return { total: Number(count?.total ?? 0), files: rows.map(fileOf) };
  });

export interface ArchiveEntryPage {
  readonly total: number;
  readonly files: ReadonlyArray<{ readonly path: string; readonly sizeBytes: number }>;
}

/**
 * One page of the entry names of a ZIP file draft, in archive order. The probe keeps a capped list
 * of names. When the archive holds more than that list (a big archive, or one probed under an older,
 * smaller cap), the names come from the archive's own central directory, so `total` and the pages
 * cover every entry. If the archive cannot be read, the kept names are all there is.
 */
export const listArchiveEntries = (
  ctx: DraftsCtx,
  draftId: string,
  offset: number,
  limit: number,
): Effect.Effect<ArchiveEntryPage | undefined, StorageError> =>
  Effect.gen(function* () {
    const row = yield* ctx.db.get<{ readonly media_meta_json: string | null }>(
      "SELECT media_meta_json FROM drafts WHERE draft_id = ?",
      [draftId],
    );
    const meta = asDoc(yield* parseJsonOr(row?.media_meta_json ?? null, {}, "media metadata"));
    const zip = asDoc(meta?.["zip"]);
    if (zip === undefined) {
      return undefined;
    }
    let names: ReadonlyArray<string> = Array.isArray(zip["names"])
      ? zip["names"].filter((name): name is string => typeof name === "string")
      : [];
    const claimed = typeof zip["total"] === "number" ? zip["total"] : names.length;
    if (zip["truncated"] === true || claimed > names.length) {
      const draft = yield* resolveDraft(ctx.db, draftId);
      const sha256 = typeof draft?.["sha256"] === "string" ? draft["sha256"] : undefined;
      const all =
        sha256 === undefined
          ? undefined
          : yield* readZipNames(ctx.blobs, sha256).pipe(Effect.orElseSucceed(() => undefined));
      if (all !== undefined && all.length >= names.length) {
        names = all;
      }
    }
    return {
      total: names.length,
      files: names.slice(offset, offset + limit).map((path) => ({ path, sizeBytes: 0 })),
    };
  });

/** One file of a site version, or `undefined`. */
export const siteAsset = (
  ctx: DraftsCtx,
  draftId: string,
  version: number,
  path: string,
): Effect.Effect<SiteFile | undefined, StorageError> =>
  Effect.map(
    ctx.db.get<AssetRow>(
      "SELECT rel_path, sha256, size_bytes, mime_type FROM draft_assets" +
        " WHERE draft_id = ? AND version = ? AND rel_path = ?",
      [draftId, version, path],
    ),
    (row) => (row === undefined ? undefined : fileOf(row)),
  );

/**
 * A live plain site draft by id: not deleted, not in the trash, and not an artifact (a draft with
 * an `artifact_type` is served only through a frame lease). The caller checks expiry and disabling.
 */
export const liveSite = (
  ctx: DraftsCtx,
  draftId: string,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const draft = yield* resolveDraft(ctx.db, draftId);
    if (
      draft === undefined ||
      truthy(draft["deletedAt"]) ||
      draft["kind"] !== "site" ||
      draftIdOf(draft) !== draftId
    ) {
      return undefined;
    }
    const row = yield* ctx.db.get<{ readonly artifact_type: string | null }>(
      "SELECT artifact_type FROM drafts WHERE draft_id = ?",
      [draftId],
    );
    return row === undefined || row.artifact_type !== null ? undefined : draft;
  });
