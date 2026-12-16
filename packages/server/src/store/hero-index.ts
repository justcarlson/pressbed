/**
 * The hero index: one card image per draft, found once and kept in the `drafts.hero_*` columns, so
 * the dashboard never opens a page to draw its card.
 *
 * `@pressbed/core/hero-image` finds the image: the share image of a page, else its first `<img>`.
 * An image of a site that the site holds itself becomes a `hero` derivative that points at the same
 * blob, so it needs no copy. An outside image is kept as a URL. A file or media draft only gets its
 * index stamp: its card image is a derivative or the file itself.
 *
 * Uploads stamp a draft as they commit it. `reindexHeroes` walks the stale rows through the partial
 * index `drafts_hero_reindex`. A row is stale when the extractor is newer than its stamp, or when the
 * stamp names other content.
 */
import { Clock, Effect, Option } from "effect";
import * as HeroImage from "@pressbed/core/hero-image";
import { refreshRefCount } from "./assets.ts";
import { blobKey } from "./blob-store.ts";
import { toSeconds } from "./content.ts";
import type { Db } from "./db.ts";
import type { DraftsCtx } from "./drafts.ts";
import type { StorageError } from "./errors.ts";

/** The hero fields of one draft row. */
export interface HeroStamp {
  readonly url: string | null;
  readonly kind: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly indexVersion: number;
  readonly contentHash: string | null;
}

export interface ReindexOptions {
  /** Scan every live draft, not only the stale ones. */
  readonly force?: boolean | undefined;
  /** Stop after this many rows. */
  readonly limit?: number | undefined;
  /** Rows per write batch. The default is 200. */
  readonly batchSize?: number | undefined;
}

export interface ReindexResult {
  readonly scanned: number;
  readonly updated: number;
  readonly skipped: number;
  /** Rows that are still stale after this run. */
  readonly remaining: number;
  readonly heroIndexVersion: number;
}

/** The longest URL a row keeps. A longer one (a data URI) would swell every dashboard page. */
const MAX_URL_LENGTH = 2048;
/** The most bytes of an entry page that the site scan reads. */
const SITE_SCAN_BYTES = 512 * 1024;
const SERVED_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);

/** A stamp that records "scanned, no image" for this content. */
const noHero = (contentHash: string): HeroStamp => ({
  url: null,
  kind: null,
  width: null,
  height: null,
  indexVersion: HeroImage.HERO_INDEX_VERSION,
  contentHash,
});

/** The stamp of an outside image, or of "no image" when the URL is too long to keep. */
export const heroStamp = (
  hero: HeroImage.HeroCandidate | undefined,
  contentHash: string,
): HeroStamp =>
  hero === undefined || hero.url.length > MAX_URL_LENGTH
    ? noHero(contentHash)
    : {
        url: hero.url,
        kind: hero.kind,
        width: hero.width,
        height: hero.height,
        indexVersion: HeroImage.HERO_INDEX_VERSION,
        contentHash,
      };

/** The hero of an uploaded page: its own image first, then the one of its Markdown source. */
export const uploadHeroStamp = (
  html: string,
  markdownHero: HeroImage.HeroCandidate | undefined,
  contentHash: string,
): HeroStamp => heroStamp(HeroImage.extractHtmlHero(html) ?? markdownHero, contentHash);

// --- Index ---------------------------------------------------------------------------------------

/** Write the hero fields and the index stamp of one draft. */
export const setDraftHero = (
  db: Db,
  draftId: string,
  stamp: HeroStamp,
): Effect.Effect<void, StorageError> =>
  Effect.asVoid(
    db.run(
      "UPDATE drafts SET hero_url = ?, hero_kind = ?, hero_width = ?, hero_height = ?," +
        " hero_index_version = ?, hero_content_hash = ? WHERE draft_id = ?",
      [
        stamp.url,
        stamp.kind,
        stamp.width,
        stamp.height,
        stamp.indexVersion,
        stamp.contentHash,
        draftId,
      ],
    ),
  );

/** The hash that names the content a stamp was made from. A new page or site version changes it. */
const EXPECTED_HASH_SQL =
  "CASE COALESCE(kind, 'doc')" +
  " WHEN 'doc' THEN COALESCE(json_extract(doc, '$.fileSha256'), '-')" +
  " WHEN 'site' THEN 'site:' || COALESCE(latest_version, 1)" +
  " ELSE COALESCE(sha256, '-') END";

const STALE_SQL = `(hero_index_version < ? OR hero_content_hash IS NULL OR hero_content_hash <> ${EXPECTED_HASH_SQL})`;

/** Whether any live draft is stale. A store that is fully indexed answers from the index alone. */
export const hasStaleHeroes = (db: Db): Effect.Effect<boolean, StorageError> =>
  Effect.map(
    db.get<{ readonly one: number }>(
      "SELECT 1 AS one FROM drafts WHERE deleted_at IS NULL AND hero_index_version < ? LIMIT 1",
      [HeroImage.HERO_INDEX_VERSION],
    ),
    (row) => row !== undefined,
  );

interface StaleRow {
  readonly rid: number | bigint;
  readonly draft_id: string;
  readonly kind: string;
  readonly version: number | bigint | null;
  readonly object: string | null;
  readonly file_sha: string | null;
  readonly entry: string | null;
  readonly expected: string;
  readonly hero_url: string | null;
  readonly hero_kind: string | null;
}

const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** The stamp of a page: its share image, as an outside URL. */
const docStamp = (ctx: DraftsCtx, row: StaleRow) =>
  Effect.gen(function* () {
    if (row.object === null || row.file_sha === null) {
      return undefined;
    }
    const html = yield* ctx.blobs.read(row.object, row.file_sha).pipe(Effect.option);
    if (Option.isNone(html)) {
      return undefined;
    }
    return heroStamp(HeroImage.extractHtmlHero(html.value), row.expected);
  });

/** One file of a site version. */
export interface SiteAsset {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mimeType: string | null;
}

/** The first bytes of a site entry page as text, or `undefined` when the blob cannot be read. */
export const siteEntryHtml = (
  blobs: DraftsCtx["blobs"],
  sha256: string | undefined,
): Effect.Effect<string | undefined> =>
  sha256 === undefined
    ? Effect.succeed(undefined)
    : blobs.getBytes(blobKey(sha256)).pipe(
        Effect.map((bytes) => textOf(bytes.subarray(0, SITE_SCAN_BYTES))),
        Effect.orElseSucceed(() => undefined),
      );

/** Drop the `hero` derivative of one version of a draft and recount the blob it named. */
const clearHeroDerivative = (db: Db, draftId: string, version: number) =>
  Effect.gen(function* () {
    const old = yield* db.get<{ readonly sha256: string }>(
      "SELECT sha256 FROM draft_derivatives WHERE draft_id = ? AND version = ? AND kind = 'hero'",
      [draftId, version],
    );
    if (old !== undefined) {
      yield* db.run(
        "DELETE FROM draft_derivatives WHERE draft_id = ? AND version = ? AND kind = 'hero'",
        [draftId, version],
      );
      yield* refreshRefCount(db, old.sha256);
    }
  });

/**
 * Find the hero of a site entry page and write it. An image that the site holds becomes a `hero`
 * derivative that names the same blob (no copy). An outside image becomes the stamp URL. The caller
 * holds the write lock and a transaction.
 */
export const writeSiteHero = (
  db: Db,
  draftId: string,
  version: number,
  entryHtml: string,
  entryPath: string,
  assets: ReadonlyArray<SiteAsset>,
  contentHash: string,
): Effect.Effect<HeroStamp, StorageError> =>
  Effect.gen(function* () {
    const byPath = new Map(assets.map((asset) => [asset.path, asset]));
    yield* clearHeroDerivative(db, draftId, version);
    const hero = HeroImage.resolveSiteHero(entryHtml, entryPath, new Set(byPath.keys()));
    if (hero === undefined) {
      return noHero(contentHash);
    }
    if (!("assetPath" in hero)) {
      return heroStamp(hero, contentHash);
    }
    const asset = byPath.get(hero.assetPath);
    if (asset === undefined || asset.mimeType === null || !SERVED_TYPES.has(asset.mimeType)) {
      return noHero(contentHash);
    }
    const now = toSeconds(yield* Clock.currentTimeMillis);
    yield* db.run(
      "INSERT INTO draft_derivatives (draft_id, version, kind, sha256, mime_type," +
        " size_bytes, width, height, created_at) VALUES (?, ?, 'hero', ?, ?, ?, ?, ?, ?)",
      [
        draftId,
        version,
        asset.sha256,
        asset.mimeType,
        asset.sizeBytes,
        hero.width,
        hero.height,
        now,
      ],
    );
    yield* refreshRefCount(db, asset.sha256);
    return noHero(contentHash);
  });

interface AssetRow {
  readonly rel_path: string;
  readonly sha256: string;
  readonly size_bytes: number | bigint;
  readonly mime_type: string | null;
}

/** The hero of a site: its shot wins, else an image of the entry page. */
const siteStamp = (ctx: DraftsCtx, row: StaleRow) =>
  Effect.gen(function* () {
    const { db } = ctx;
    const version = Number(row.version ?? 1);
    const shot = yield* db.get<{ readonly sha256: string }>(
      "SELECT sha256 FROM draft_derivatives WHERE draft_id = ? AND version = ?" +
        " AND kind = 'site_shot'",
      [row.draft_id, version],
    );
    if (shot !== undefined) {
      return noHero(row.expected);
    }
    const entryPath = row.entry ?? "index.html";
    const rows = yield* db.all<AssetRow>(
      "SELECT rel_path, sha256, size_bytes, mime_type FROM draft_assets" +
        " WHERE draft_id = ? AND version = ?",
      [row.draft_id, version],
    );
    const assets = rows.map((asset) => ({
      path: asset.rel_path,
      sha256: asset.sha256,
      sizeBytes: Number(asset.size_bytes),
      mimeType: asset.mime_type,
    }));
    const entry = assets.find((asset) => asset.path === entryPath);
    if (entry === undefined) {
      return undefined;
    }
    const html = yield* siteEntryHtml(ctx.blobs, entry.sha256);
    if (html === undefined) {
      return undefined;
    }
    return yield* ctx.writeLock.withPermit(
      db.tx(writeSiteHero(db, row.draft_id, version, html, entryPath, assets, row.expected)),
    );
  });

const stampOf = (ctx: DraftsCtx, row: StaleRow) =>
  row.kind === "doc"
    ? docStamp(ctx, row)
    : row.kind === "site"
      ? siteStamp(ctx, row)
      : // A file or media draft keeps no hero URL: its card image is a derivative or the file itself.
        Effect.succeed(noHero(row.expected));

const sameHero = (stamp: HeroStamp, row: StaleRow): boolean =>
  stamp.url === row.hero_url && stamp.kind === row.hero_kind;

const DEFAULT_BATCH = 200;

/**
 * Scan the stale drafts and stamp each. A draft whose page cannot be read keeps its old stamp, so the
 * next run tries it again. A second run without `force` finds nothing to scan.
 */
export const reindexHeroes = (
  ctx: DraftsCtx,
  options?: ReindexOptions | undefined,
): Effect.Effect<ReindexResult, StorageError> =>
  Effect.gen(function* () {
    const { db } = ctx;
    const force = options?.force === true;
    const limit = options?.limit === undefined ? Infinity : Math.max(0, options.limit);
    const batchSize = Math.max(1, options?.batchSize ?? DEFAULT_BATCH);
    let scanned = 0;
    let updated = 0;
    let cursor = 0;
    while (scanned < limit) {
      const take = Math.min(batchSize, limit - scanned);
      const rows = yield* db.all<StaleRow>(
        "SELECT rowid AS rid, draft_id, COALESCE(kind, 'doc') AS kind, latest_version AS version," +
          " json_extract(doc, '$.currentObject') AS object," +
          " json_extract(doc, '$.fileSha256') AS file_sha," +
          " json_extract(doc, '$.entry') AS entry," +
          ` ${EXPECTED_HASH_SQL} AS expected, hero_url, hero_kind FROM drafts` +
          ` WHERE deleted_at IS NULL AND rowid > ?${force ? "" : ` AND ${STALE_SQL}`}` +
          " ORDER BY rowid LIMIT ?",
        force ? [cursor, take] : [cursor, HeroImage.HERO_INDEX_VERSION, take],
      );
      if (rows.length === 0) {
        break;
      }
      const stamps = yield* Effect.forEach(rows, (row) =>
        Effect.map(stampOf(ctx, row), (stamp) => ({ row, stamp })),
      );
      yield* ctx.writeLock.withPermit(
        db.tx(
          Effect.forEach(
            stamps,
            ({ row, stamp }) =>
              stamp === undefined ? Effect.void : setDraftHero(db, row.draft_id, stamp),
            { discard: true },
          ),
        ),
      );
      for (const { row, stamp } of stamps) {
        if (stamp !== undefined && (stamp.url !== null || !sameHero(stamp, row))) {
          updated += 1;
        }
      }
      scanned += rows.length;
      cursor = Number(rows[rows.length - 1]?.rid ?? cursor);
    }
    const left = yield* db.get<{ readonly n: number | bigint }>(
      `SELECT COUNT(*) AS n FROM drafts WHERE deleted_at IS NULL AND ${STALE_SQL}`,
      [HeroImage.HERO_INDEX_VERSION],
    );
    return {
      scanned,
      updated,
      skipped: scanned - updated,
      remaining: Number(left?.n ?? 0),
      heroIndexVersion: HeroImage.HERO_INDEX_VERSION,
    };
  });
