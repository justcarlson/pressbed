/**
 * The hero index: one card image per draft, found once and kept in the `drafts.hero_*` columns, so
 * the dashboard never opens a page to draw its card.
 *
 * A page or site entry is scanned for its share image (`og:image`, `twitter:image`) or its first
 * `<img>`. An image of a site that the site holds itself becomes a `hero` derivative that points at
 * the same blob, so it needs no copy. An outside image is kept as a URL. A file or media draft only
 * gets its index stamp: its card image is a derivative or the file itself.
 *
 * `reindexHeroes` walks the stale rows through the partial index `drafts_hero_reindex`. A row is
 * stale when the extractor is newer than its stamp, or when the stamp names other content.
 */
import { Clock, Effect, Option } from "effect";
import { refreshRefCount } from "./assets.ts";
import { blobKey } from "./blob-store.ts";
import { toSeconds } from "./content.ts";
import type { Db } from "./db.ts";
import type { DraftsCtx } from "./drafts.ts";
import type { StorageError } from "./errors.ts";

/** One image found in a page. */
export interface HeroImage {
  readonly url: string;
  readonly kind: string;
  readonly width: number | null;
  readonly height: number | null;
}

/** The image of a site entry: a file of the site, or an outside URL. */
export interface SiteHero {
  readonly assetPath?: string | undefined;
  readonly url?: string | undefined;
  readonly kind: string;
  readonly width: number | null;
  readonly height: number | null;
}

/** Finds the hero image of a page. Raise `version` when the rules change, to rescan every draft. */
export interface HeroExtractor {
  readonly version: number;
  readonly extractHtml: (
    html: string,
    options?: { readonly allowRelative?: boolean | undefined },
  ) => HeroImage | undefined;
  readonly resolveSite: (
    entryHtml: string,
    entryPath: string,
    availablePaths: ReadonlySet<string>,
  ) => SiteHero | undefined;
}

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

// --- Default extractor ---------------------------------------------------------------------------

/** The most characters of a page that the extractor reads. A share image sits in the head. */
const SCAN_LIMIT = 512 * 1024;
const MAX_URL_LENGTH = 2048;
const TAG_RE = /<(meta|img)\b[^>]*>/giu;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gu;
const SHARE_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["og:image:secure_url", "og_image"],
  ["og:image:url", "og_image"],
  ["og:image", "og_image"],
  ["twitter:image", "twitter_image"],
  ["twitter:image:src", "twitter_image"],
];
const SERVED_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);

const attributes = (tag: string): ReadonlyMap<string, string> => {
  const found = new Map<string, string>();
  for (const match of tag.matchAll(ATTR_RE)) {
    const name = (match[1] ?? "").toLowerCase();
    if (!found.has(name)) {
      found.set(name, (match[2] ?? match[3] ?? match[4] ?? "").trim());
    }
  }
  return found;
};

const unescapeUrl = (value: string): string =>
  value.replaceAll("&amp;", "&").replaceAll("&#38;", "&");

const dimension = (value: string | undefined): number | null => {
  if (value === undefined || !/^\d{1,5}$/u.test(value)) {
    return null;
  }
  const n = Number(value);
  return n > 0 ? n : null;
};

const isOutsideUrl = (value: string): boolean => /^https?:\/\/[^\s/]/iu.test(value);

/** Drop the query and fragment, resolve `.` and `..` against the entry's folder. */
const sitePath = (reference: string, entryPath: string): string | undefined => {
  const bare = reference.split("#")[0]?.split("?")[0] ?? "";
  if (bare === "" || /^[a-z][a-z0-9+.-]*:/iu.test(bare) || bare.startsWith("//")) {
    return undefined;
  }
  let decoded = bare;
  if (bare.includes("%")) {
    const attempt = Option.liftThrowable(decodeURIComponent)(bare);
    decoded = Option.isSome(attempt) ? attempt.value : bare;
  }
  const base = decoded.startsWith("/") ? [] : entryPath.split("/").slice(0, -1);
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (base.length === 0) {
        return undefined;
      }
      base.pop();
    } else {
      base.push(part);
    }
  }
  return base.length === 0 ? undefined : base.join("/");
};

interface Candidate {
  readonly reference: string;
  readonly kind: string;
  readonly width: number | null;
  readonly height: number | null;
}

/** The share image of a page first, else its first `<img>`. */
const candidatesOf = (html: string): ReadonlyArray<Candidate> => {
  const text = html.length > SCAN_LIMIT ? html.slice(0, SCAN_LIMIT) : html;
  const shares = new Map<string, string>();
  let shareWidth: number | null = null;
  let shareHeight: number | null = null;
  const images: Array<Candidate> = [];
  for (const match of text.matchAll(TAG_RE)) {
    const attrs = attributes(match[0]);
    if (match[1]?.toLowerCase() === "meta") {
      const key = (attrs.get("property") ?? attrs.get("name") ?? "").toLowerCase();
      const content = attrs.get("content");
      if (content === undefined || content === "") {
        continue;
      }
      if (key === "og:image:width") {
        shareWidth = dimension(content);
      } else if (key === "og:image:height") {
        shareHeight = dimension(content);
      } else if (!shares.has(key)) {
        shares.set(key, unescapeUrl(content));
      }
    } else {
      const src = attrs.get("src");
      if (src !== undefined && src !== "" && images.length < 8) {
        images.push({
          reference: unescapeUrl(src),
          kind: "img",
          width: dimension(attrs.get("width")),
          height: dimension(attrs.get("height")),
        });
      }
    }
  }
  const ordered: Array<Candidate> = [];
  for (const [key, kind] of SHARE_KEYS) {
    const reference = shares.get(key);
    if (reference !== undefined) {
      ordered.push({ reference, kind, width: shareWidth, height: shareHeight });
    }
  }
  return [...ordered, ...images];
};

/** The built-in extractor: share meta tags, then the first image of the page. */
export const defaultHeroExtractor: HeroExtractor = {
  version: 1,
  extractHtml: (html, options) => {
    for (const candidate of candidatesOf(html)) {
      if (candidate.reference.length > MAX_URL_LENGTH) {
        continue;
      }
      if (
        isOutsideUrl(candidate.reference) ||
        (options?.allowRelative === true && sitePath(candidate.reference, "x") !== undefined)
      ) {
        return {
          url: candidate.reference,
          kind: candidate.kind,
          width: candidate.width,
          height: candidate.height,
        };
      }
    }
    return undefined;
  },
  resolveSite: (entryHtml, entryPath, availablePaths) => {
    for (const candidate of candidatesOf(entryHtml)) {
      if (candidate.reference.length > MAX_URL_LENGTH) {
        continue;
      }
      if (isOutsideUrl(candidate.reference)) {
        return {
          url: candidate.reference,
          kind: candidate.kind,
          width: candidate.width,
          height: candidate.height,
        };
      }
      const path = sitePath(candidate.reference, entryPath);
      if (path !== undefined && availablePaths.has(path)) {
        return {
          assetPath: path,
          kind: candidate.kind,
          width: candidate.width,
          height: candidate.height,
        };
      }
    }
    return undefined;
  },
};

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

interface StaleRow {
  readonly rid: number | bigint;
  readonly draft_id: string;
  readonly kind: string;
  readonly version: number | bigint | null;
  readonly object: string | null;
  readonly file_sha: string | null;
  readonly entry: string | null;
  readonly mime_type: string | null;
  readonly expected: string;
  readonly hero_url: string | null;
  readonly hero_kind: string | null;
}

const NO_HERO = (version: number, hash: string): HeroStamp => ({
  url: null,
  kind: null,
  width: null,
  height: null,
  indexVersion: version,
  contentHash: hash,
});

const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** The stamp of a page: its share image, as an outside URL. */
const docStamp = (ctx: DraftsCtx, extractor: HeroExtractor, row: StaleRow) =>
  Effect.gen(function* () {
    if (row.object === null || row.file_sha === null) {
      return undefined;
    }
    const html = yield* ctx.blobs.read(row.object, row.file_sha).pipe(Effect.option);
    if (Option.isNone(html)) {
      return undefined;
    }
    const hero = extractor.extractHtml(html.value);
    return hero === undefined
      ? NO_HERO(extractor.version, row.expected)
      : {
          url: hero.url,
          kind: hero.kind,
          width: hero.width,
          height: hero.height,
          indexVersion: extractor.version,
          contentHash: row.expected,
        };
  });

interface AssetRow {
  readonly rel_path: string;
  readonly sha256: string;
  readonly size_bytes: number | bigint;
  readonly mime_type: string | null;
}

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

/** The hero of a site: its shot wins, else an image of the entry page. */
const siteStamp = (ctx: DraftsCtx, extractor: HeroExtractor, row: StaleRow) =>
  Effect.gen(function* () {
    const { db } = ctx;
    const version = Number(row.version ?? 1);
    const shot = yield* db.get<{ readonly sha256: string }>(
      "SELECT sha256 FROM draft_derivatives WHERE draft_id = ? AND version = ?" +
        " AND kind = 'site_shot'",
      [row.draft_id, version],
    );
    if (shot !== undefined) {
      return NO_HERO(extractor.version, row.expected);
    }
    const entryPath = row.entry ?? "index.html";
    const assets = yield* db.all<AssetRow>(
      "SELECT rel_path, sha256, size_bytes, mime_type FROM draft_assets" +
        " WHERE draft_id = ? AND version = ?",
      [row.draft_id, version],
    );
    const byPath = new Map(assets.map((asset) => [asset.rel_path, asset]));
    const entry = byPath.get(entryPath);
    if (entry === undefined) {
      return undefined;
    }
    const bytes = yield* ctx.blobs.getBytes(blobKey(entry.sha256)).pipe(Effect.option);
    if (Option.isNone(bytes)) {
      return undefined;
    }
    const hero = extractor.resolveSite(
      textOf(bytes.value.subarray(0, 512 * 1024)),
      entryPath,
      new Set(byPath.keys()),
    );
    const asset = hero?.assetPath === undefined ? undefined : byPath.get(hero.assetPath);
    if (hero === undefined) {
      return NO_HERO(extractor.version, row.expected);
    }
    if (asset !== undefined && asset.mime_type !== null && SERVED_TYPES.has(asset.mime_type)) {
      const now = toSeconds(yield* Clock.currentTimeMillis);
      yield* ctx.writeLock.withPermit(
        db.tx(
          Effect.gen(function* () {
            yield* clearHeroDerivative(db, row.draft_id, version);
            yield* db.run(
              "INSERT INTO draft_derivatives (draft_id, version, kind, sha256, mime_type," +
                " size_bytes, width, height, created_at) VALUES (?, ?, 'hero', ?, ?, ?, ?, ?, ?)",
              [
                row.draft_id,
                version,
                asset.sha256,
                asset.mime_type,
                Number(asset.size_bytes),
                hero.width,
                hero.height,
                now,
              ],
            );
            yield* refreshRefCount(db, asset.sha256);
          }),
        ),
      );
      return NO_HERO(extractor.version, row.expected);
    }
    if (hero.url !== undefined) {
      return {
        url: hero.url,
        kind: hero.kind,
        width: hero.width,
        height: hero.height,
        indexVersion: extractor.version,
        contentHash: row.expected,
      };
    }
    return NO_HERO(extractor.version, row.expected);
  });

/** A file or media draft keeps no hero URL: its card image is a derivative or the file itself. */
const fileStamp = (extractor: HeroExtractor, row: StaleRow): HeroStamp =>
  NO_HERO(extractor.version, row.expected);

const stampOf = (ctx: DraftsCtx, extractor: HeroExtractor, row: StaleRow) =>
  row.kind === "doc"
    ? docStamp(ctx, extractor, row)
    : row.kind === "site"
      ? siteStamp(ctx, extractor, row)
      : Effect.succeed(fileStamp(extractor, row));

const sameHero = (stamp: HeroStamp, row: StaleRow): boolean =>
  stamp.url === row.hero_url && stamp.kind === row.hero_kind;

const DEFAULT_BATCH = 200;

/**
 * Scan the stale drafts and stamp each. A draft whose page cannot be read keeps its old stamp, so the
 * next run tries it again. A second run without `force` finds nothing to scan.
 */
export const reindexHeroes = (
  ctx: DraftsCtx,
  extractor: HeroExtractor,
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
          " json_extract(doc, '$.entry') AS entry, mime_type," +
          ` ${EXPECTED_HASH_SQL} AS expected, hero_url, hero_kind FROM drafts` +
          ` WHERE deleted_at IS NULL AND rowid > ?${force ? "" : ` AND ${STALE_SQL}`}` +
          " ORDER BY rowid LIMIT ?",
        force ? [cursor, take] : [cursor, extractor.version, take],
      );
      if (rows.length === 0) {
        break;
      }
      const stamps = yield* Effect.forEach(rows, (row) =>
        Effect.map(stampOf(ctx, extractor, row), (stamp) => ({ row, stamp })),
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
      [extractor.version],
    );
    return {
      scanned,
      updated,
      skipped: scanned - updated,
      remaining: Number(left?.n ?? 0),
      heroIndexVersion: extractor.version,
    };
  });
