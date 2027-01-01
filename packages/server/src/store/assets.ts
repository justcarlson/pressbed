/**
 * Content drafts: file and media drafts, the blobs they name, resumable uploads, the trash and the
 * sweep.
 *
 * A blob is stored once under its SHA-256 (`content_blobs`). A draft names it, and `ref_count`
 * says how many rows do. An unnamed blob stays while its lease runs; the sweep removes it after.
 * Every function that changes rows and objects together holds `ctx.writeLock`.
 */
import { Clock, Effect } from "effect";
import { HERO_INDEX_VERSION } from "@pressbed/core/hero-image";
import { slugProblem } from "@pressbed/core/schemas";
import { blobKey, isSha256, partKey, type BlobStoreShape } from "./blob-store.ts";
import { LEASE_SECONDS, REF_COUNT_SQL, toSeconds } from "./content.ts";
import type { Db } from "./db.ts";
import {
  ConflictError,
  InvalidInput,
  NotFoundError,
  PolicyLimit,
  StorageError,
  type StoreError,
} from "./errors.ts";
import {
  accountOf,
  decodeDraft,
  draftIdOf,
  draftIdTaken,
  findBySlug,
  insertVersionRow,
  normalizeTagList,
  repoLabelOf,
  resolveDraft,
  saveDraftRow,
  syncTagRows,
  trimSlash,
} from "./drafts.ts";
import type { DraftsCtx } from "./drafts.ts";
import { enqueueJobs, indexNames, stepsFor } from "./ingest-queue.ts";
import { listGrants } from "./sharing.ts";
import type { GrantInput } from "./upsert.ts";
import type { Doc } from "./util.ts";
import {
  asArray,
  asDoc,
  asInt,
  asString,
  cleanText,
  docJson,
  isoFromMillis,
  newId,
  parseJsonOr,
  textOrNull,
  tokenUrlsafe,
  truthy,
} from "./util.ts";

/** The bytes of one resumable upload part. */
export const PART_BYTES = 8 * 1024 * 1024;
const MAX_PARTS = 10_000;
/** Seconds an unfinished upload session stays open. */
const SESSION_SECONDS = 86_400;

/** The limits a content call reads from the server settings. */
export interface ContentLimits {
  readonly maxBlobBytes: number;
  /** The most content bytes the store holds. 0 means no limit. */
  readonly storageQuotaBytes: number;
  readonly blobGcGraceSeconds: number;
  readonly trashRetentionDays: number;
}

export interface BlobSpec {
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface BlobCheck {
  readonly present: ReadonlyArray<string>;
  readonly missing: ReadonlyArray<string>;
}

const nowSeconds = Effect.map(Clock.currentTimeMillis, toSeconds);

const invalid = (message: string): Effect.Effect<never, InvalidInput> =>
  Effect.fail(new InvalidInput({ message }));

// --- Blobs --------------------------------------------------------------------------------------

interface BlobRow {
  readonly size_bytes: number | bigint;
  readonly mime_type: string | null;
}

const leaseKey = (accountId: string, hash: string) => `blob-lease:${accountId}:${hash}`;

const leaseBlob = (
  db: Db,
  accountId: string | undefined,
  sha256: string,
  expiresAt: number,
): Effect.Effect<void, StorageError> =>
  accountId === undefined
    ? Effect.void
    : Effect.asVoid(
        db.run(
          "INSERT INTO meta_extra (key, value) VALUES (?, ?)" +
            " ON CONFLICT (key) DO UPDATE SET" +
            " value = CAST(MAX(CAST(meta_extra.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)",
          [leaseKey(accountId, sha256), String(expiresAt)],
        ),
      );

export const availableBlob = (db: Db, hash: string, accountId?: string) =>
  accountId === undefined
    ? db.get<BlobRow>("SELECT size_bytes, mime_type FROM content_blobs WHERE sha256 = ?", [hash])
    : Effect.flatMap(nowSeconds, (now) =>
        db.get<BlobRow>(
          "SELECT size_bytes, mime_type FROM content_blobs WHERE sha256 = ? AND (" +
            "EXISTS (SELECT 1 FROM meta_extra WHERE key = ? AND CAST(value AS INTEGER) > ?) OR " +
            "EXISTS (SELECT 1 FROM drafts WHERE sha256 = ? AND account_id = ? AND deleted_at IS NULL) OR " +
            "EXISTS (SELECT 1 FROM draft_assets a JOIN drafts d ON d.draft_id = a.draft_id" +
            " WHERE a.sha256 = ? AND d.account_id = ? AND d.deleted_at IS NULL))",
          [hash, leaseKey(accountId, hash), now, hash, accountId, hash, accountId],
        ),
      );

/** Split the blobs into the ones the store holds and the ones it lacks. A held blob gets a lease. */
export const checkBlobs = (
  ctx: DraftsCtx,
  specs: ReadonlyArray<BlobSpec>,
  accountId?: string,
): Effect.Effect<BlobCheck, StorageError> =>
  ctx.writeLock.withPermit(
    Effect.gen(function* () {
      const now = yield* nowSeconds;
      const present: Array<string> = [];
      const missing: Array<string> = [];
      for (const spec of specs) {
        const row = yield* availableBlob(ctx.db, spec.sha256, accountId);
        if (row === undefined) {
          missing.push(spec.sha256);
          continue;
        }
        const stored = yield* ctx.blobs.head(blobKey(spec.sha256));
        if (
          stored !== undefined &&
          Number(row.size_bytes) === spec.sizeBytes &&
          stored.size === spec.sizeBytes
        ) {
          const until = now + LEASE_SECONDS;
          yield* ctx.db.run(
            "UPDATE content_blobs SET leased_until = MAX(leased_until, ?) WHERE sha256 = ?",
            [until, spec.sha256],
          );
          yield* leaseBlob(ctx.db, accountId, spec.sha256, until);
          present.push(spec.sha256);
        } else {
          missing.push(spec.sha256);
        }
      }
      return { present, missing };
    }),
  );

const usedBytes = (db: Db): Effect.Effect<number, StorageError> =>
  Effect.map(
    db.get<{ readonly used: number | bigint }>(
      "SELECT COALESCE(SUM(size_bytes), 0) AS used FROM content_blobs",
    ),
    (row) => Number(row?.used ?? 0),
  );

/** The most bytes one upload may hold: the blob limit, cut down to what the quota has left. */
export const uploadCeiling = (
  ctx: DraftsCtx,
  limits: ContentLimits,
  sha256: string | undefined,
): Effect.Effect<number, StorageError> =>
  Effect.gen(function* () {
    if (limits.storageQuotaBytes === 0) {
      return limits.maxBlobBytes;
    }
    const known =
      sha256 === undefined
        ? undefined
        : yield* ctx.db.get("SELECT 1 AS found FROM content_blobs WHERE sha256 = ?", [sha256]);
    if (known !== undefined) {
      return limits.maxBlobBytes;
    }
    const room = Math.max(0, limits.storageQuotaBytes - (yield* usedBytes(ctx.db)));
    return Math.min(limits.maxBlobBytes, room);
  });

/**
 * Record a blob that is now in storage and lease it for an hour. It fails when the quota is full,
 * and then removes a blob nobody had recorded.
 */
export const registerBlob = (
  ctx: DraftsCtx,
  limits: ContentLimits,
  blob: { readonly sha256: string; readonly size: number; readonly mimeType: string | null },
  accountId?: string,
): Effect.Effect<BlobSpec, StoreError> =>
  ctx.writeLock.withPermit(
    Effect.gen(function* () {
      const key = blobKey(blob.sha256);
      if ((yield* ctx.blobs.head(key)) === undefined) {
        return yield* new ConflictError({
          message: "The blob was removed while it was recorded. Upload it again.",
          code: "blob_gone",
        });
      }
      const now = yield* nowSeconds;
      const lease =
        limits.blobGcGraceSeconds > 0
          ? Math.min(LEASE_SECONDS, limits.blobGcGraceSeconds)
          : LEASE_SECONDS;
      const known = yield* ctx.db.get("SELECT 1 AS found FROM content_blobs WHERE sha256 = ?", [
        blob.sha256,
      ]);
      if (known === undefined) {
        const used = yield* usedBytes(ctx.db);
        if (limits.storageQuotaBytes > 0 && used + blob.size > limits.storageQuotaBytes) {
          yield* ctx.blobs.deleteBlob(key);
          return yield* new PolicyLimit({ message: "The storage quota is full." });
        }
        yield* ctx.db.run(
          "INSERT INTO content_blobs (sha256, size_bytes, mime_type, ref_count, leased_until," +
            " created_at) VALUES (?, ?, ?, 0, ?, ?)",
          [blob.sha256, blob.size, blob.mimeType, now + lease, now],
        );
      } else {
        yield* ctx.db.run(
          "UPDATE content_blobs SET leased_until = MAX(leased_until, ?)," +
            " mime_type = COALESCE(mime_type, ?) WHERE sha256 = ?",
          [now + lease, blob.mimeType, blob.sha256],
        );
      }
      yield* leaseBlob(ctx.db, accountId, blob.sha256, now + LEASE_SECONDS);
      return { sha256: blob.sha256, sizeBytes: blob.size };
    }),
  );

/** Store a streamed body as the blob `sha256`. The hash and the limits are checked on the way in. */
export const putBlob = (
  ctx: DraftsCtx,
  limits: ContentLimits,
  sha256: string,
  body: ReadableStream<Uint8Array>,
  mimeType: string | null,
  accountId?: string,
): Effect.Effect<BlobSpec, StoreError> =>
  Effect.gen(function* () {
    const maxBytes = yield* uploadCeiling(ctx, limits, sha256);
    const stored = yield* ctx.blobs.putContent(body, { maxBytes, expectedSha256: sha256 });
    return yield* registerBlob(ctx, limits, { ...stored, mimeType }, accountId);
  });

// --- Resumable uploads --------------------------------------------------------------------------

export interface SessionInput {
  readonly sha256?: string | undefined;
  readonly mimeType: string | null;
  readonly totalBytes: number;
}

export interface SessionStart {
  readonly id: string;
  readonly partBytes: number;
  readonly partCount: number;
  readonly expiresAt: string;
}

interface SessionRow {
  readonly id: string;
  readonly account_id: string;
  readonly expected_sha256: string | null;
  readonly mime_type: string | null;
  readonly total_bytes: number | bigint;
  readonly received_bytes: number | bigint;
  readonly parts_json: string;
  readonly expires_at: number | bigint;
}

interface PartRecord {
  readonly index: number;
  readonly size: number;
}

/** Open an upload session. The size is checked against the blob limit and the quota now. */
export const createUploadSession = (
  ctx: DraftsCtx,
  limits: ContentLimits,
  accountId: string,
  input: SessionInput,
): Effect.Effect<SessionStart, StoreError> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(input.totalBytes) || input.totalBytes < 1) {
      return yield* invalid("totalBytes must be a positive whole number.");
    }
    if (input.sha256 !== undefined && !isSha256(input.sha256)) {
      return yield* invalid("sha256 must be 64 lower-case hex characters.");
    }
    if (input.totalBytes > (yield* uploadCeiling(ctx, limits, input.sha256))) {
      return yield* new PolicyLimit({ message: "The upload is larger than the blob limit." });
    }
    const now = yield* nowSeconds;
    const id = tokenUrlsafe(12);
    yield* ctx.db.run(
      "INSERT INTO upload_sessions (id, account_id, expected_sha256, mime_type, total_bytes," +
        " received_bytes, parts_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 0, '[]', ?, ?)",
      [
        id,
        accountId,
        input.sha256 ?? null,
        input.mimeType,
        input.totalBytes,
        now + SESSION_SECONDS,
        now,
      ],
    );
    return {
      id,
      partBytes: PART_BYTES,
      partCount: Math.ceil(input.totalBytes / PART_BYTES),
      expiresAt: isoFromMillis((now + SESSION_SECONDS) * 1000),
    };
  });

const loadSession = (
  db: Db,
  accountId: string,
  id: string,
): Effect.Effect<SessionRow, StorageError | NotFoundError> =>
  Effect.gen(function* () {
    const row = yield* db.get<SessionRow>("SELECT * FROM upload_sessions WHERE id = ?", [id]);
    const now = yield* nowSeconds;
    if (row === undefined || row.account_id !== accountId || Number(row.expires_at) <= now) {
      return yield* new NotFoundError({ message: "Upload session not found." });
    }
    return row;
  });

const partsOf = (row: SessionRow): Effect.Effect<ReadonlyArray<PartRecord>, StorageError> =>
  Effect.map(parseJsonOr(row.parts_json, [], "upload parts"), (value) =>
    asArray(value).flatMap((item) => {
      const part = asDoc(item);
      const index = asInt(part?.["index"]);
      const size = asInt(part?.["size"]);
      return index === undefined || size === undefined ? [] : [{ index, size }];
    }),
  );

export interface PartResult {
  readonly index: number;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly receivedBytes: number;
}

/** Store one part of a session. Sending a part again replaces it. */
export const putUploadPart = (
  ctx: DraftsCtx,
  accountId: string,
  id: string,
  index: number,
  body: ReadableStream<Uint8Array>,
): Effect.Effect<PartResult, StoreError> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_PARTS) {
      return yield* invalid("The part index is out of range.");
    }
    const session = yield* loadSession(ctx.db, accountId, id);
    const stored = yield* ctx.blobs.putPart(partKey(id, index), body, PART_BYTES);
    return yield* ctx.writeLock.withPermit(
      ctx.db.tx(
        Effect.gen(function* () {
          const fresh = yield* loadSession(ctx.db, accountId, id);
          const parts = [
            ...(yield* partsOf(fresh)).filter((part) => part.index !== index),
            { index, size: stored.size },
          ].sort((a, b) => a.index - b.index);
          const received = parts.reduce((sum, part) => sum + part.size, 0);
          if (received > Number(session.total_bytes)) {
            yield* ctx.blobs.deleteBlob(partKey(id, index));
            return yield* new PolicyLimit({
              message: "The parts hold more than the session size.",
            });
          }
          yield* ctx.db.run(
            "UPDATE upload_sessions SET parts_json = ?, received_bytes = ? WHERE id = ?",
            [docJson(parts), received, id],
          );
          return { index, sizeBytes: stored.size, sha256: stored.sha256, receivedBytes: received };
        }),
      ),
    );
  });

/** One stream over the parts, in order. */
const joinedStream = (
  blobs: BlobStoreShape,
  keys: ReadonlyArray<string>,
): ReadableStream<Uint8Array> => {
  let next = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      for (;;) {
        if (reader === undefined) {
          const key = keys[next];
          if (key === undefined) {
            controller.close();
            return;
          }
          next += 1;
          const part = await Effect.runPromise(
            blobs.getStream(key).pipe(Effect.orElseSucceed(() => undefined)),
          );
          if (part === undefined) {
            controller.error(new StorageError({ message: "An upload part is unavailable." }));
            return;
          }
          reader = part.getReader();
        }
        const chunk = await reader.read();
        if (chunk.done) {
          reader = undefined;
        } else {
          controller.enqueue(chunk.value);
          return;
        }
      }
    },
  });
};

/** Join the parts into one blob. The size, the hash and the quota are checked first. */
export const completeUpload = (
  ctx: DraftsCtx,
  limits: ContentLimits,
  accountId: string,
  id: string,
  isolated = false,
): Effect.Effect<BlobSpec, StoreError> =>
  Effect.gen(function* () {
    const session = yield* loadSession(ctx.db, accountId, id);
    const parts = yield* partsOf(session);
    const total = Number(session.total_bytes);
    const contiguous = parts.every((part, position) => part.index === position);
    if (
      !contiguous ||
      parts.length === 0 ||
      parts.reduce((sum, part) => sum + part.size, 0) !== total
    ) {
      return yield* invalid("The upload is incomplete: send every part first.");
    }
    const keys = parts.map((part) => partKey(id, part.index));
    const maxBytes = yield* uploadCeiling(ctx, limits, session.expected_sha256 ?? undefined);
    const stored = yield* ctx.blobs.putContent(joinedStream(ctx.blobs, keys), {
      maxBytes: Math.min(total, maxBytes),
      expectedSha256: session.expected_sha256 ?? undefined,
    });
    const blob = yield* registerBlob(
      ctx,
      limits,
      { ...stored, mimeType: session.mime_type },
      isolated ? accountId : undefined,
    );
    yield* dropSession(ctx, id, keys);
    return blob;
  });

const dropSession = (
  ctx: DraftsCtx,
  id: string,
  keys: ReadonlyArray<string>,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    yield* Effect.forEach(keys, (key) => Effect.ignore(ctx.blobs.deleteBlob(key)), {
      discard: true,
    });
    yield* ctx.db.run("DELETE FROM upload_sessions WHERE id = ?", [id]);
  });

// --- File and media drafts ----------------------------------------------------------------------

export interface FileInput {
  readonly isolated?: boolean;
  readonly accountId: string;
  readonly sha256: string;
  readonly filename: string | null;
  readonly title?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly slug?: string | null | undefined;
  /** The content type the client sent; it falls back to the blob's own type. */
  readonly mimeType?: string | null | undefined;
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

export interface FileCommit {
  readonly draft: Doc | undefined;
  /** Blobs the commit needs and the store lacks. */
  readonly missing: ReadonlyArray<string>;
}

const MEDIA_RE = /^(?:image|video|audio)\//u;

/** `media` for an image, video or audio type, else `file`. */
export const kindOfMime = (mimeType: string | null | undefined): "file" | "media" =>
  mimeType !== null && mimeType !== undefined && MEDIA_RE.test(mimeType) ? "media" : "file";

const fileTitle = (input: FileInput): string =>
  cleanText(input.title) ?? cleanText(input.filename) ?? input.sha256.slice(0, 12);

/**
 * Commit a file or media draft that names a stored blob. The blob must exist: a blob the sweep
 * removed in the meantime is reported in `missing`, and the caller uploads it again.
 */
export const commitFile = (
  ctx: DraftsCtx,
  input: FileInput,
): Effect.Effect<FileCommit, StoreError> =>
  ctx.writeLock.withPermit(
    Effect.gen(function* () {
      if (!isSha256(input.sha256)) {
        return yield* invalid("sha256 must be 64 lower-case hex characters.");
      }
      const slug = input.slug ?? null;
      if (slug !== null) {
        const problem = slugProblem(slug);
        if (problem !== undefined) {
          return yield* invalid(problem);
        }
      }
      const tags = yield* normalizeTagList(input.tags);
      const stored = yield* availableBlob(
        ctx.db,
        input.sha256,
        input.isolated ? input.accountId : undefined,
      );
      if (stored === undefined || (yield* ctx.blobs.head(blobKey(input.sha256))) === undefined) {
        return { draft: undefined, missing: [input.sha256] };
      }
      const mimeType =
        cleanText(input.mimeType, 127) ?? stored.mime_type ?? "application/octet-stream";
      const kind = kindOfMime(mimeType);
      const sizeBytes = Number(stored.size_bytes);
      const nowMs = yield* Clock.currentTimeMillis;
      const stamp = isoFromMillis(nowMs);
      const base = trimSlash(input.baseUrl);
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
          const versionId = newId();
          const workspace = input.workspace ?? input.defaultWorkspace ?? null;
          const doc: Doc = {
            draftId,
            slug,
            title: fileTitle(input),
            filename: input.filename,
            latestVersionNumber: 1,
            createdAt: stamp,
            updatedAt: stamp,
            publicUrl: `${base}/f/${slug ?? draftId}`,
            accountId: input.accountId,
            description: cleanText(input.description, 1000) ?? null,
            kind,
            mimeType,
            sizeBytes,
            sha256: input.sha256,
            fileSha256: input.sha256,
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
            "UPDATE drafts SET kind = ?, mime_type = ?, size_bytes = ?, sha256 = ?," +
              " hero_index_version = ?, hero_content_hash = ?," +
              " provenance_agent = ?, provenance_source = ?, expires_at = ? WHERE draft_id = ?",
            [
              kind,
              mimeType,
              sizeBytes,
              input.sha256,
              HERO_INDEX_VERSION,
              input.sha256,
              textOrNull(cleanText(input.agent, 200)),
              textOrNull(cleanText(input.source, 64)),
              input.expiresAt ?? null,
              draftId,
            ],
          );
          yield* insertVersionRow(ctx.db, draftId, 1, {
            versionId,
            versionNumber: 1,
            createdAt: stamp,
            fileSize: sizeBytes,
            fileSha256: input.sha256,
            contentHash: input.sha256,
            filename: input.filename,
            pageCount: 0,
            eventType: "draft.created",
          });
          yield* syncTagRows(ctx.db, draftId, tags);
          yield* refreshRefCount(ctx.db, input.sha256);
          // Names and agent are searchable at once. The jobs wait for a worker.
          yield* indexNames(
            ctx.db,
            draftId,
            [input.filename ?? "", fileTitle(input)],
            cleanText(input.agent, 200),
          );
          yield* enqueueJobs(
            ctx.db,
            draftId,
            1,
            stepsFor({ kind, mimeType, filename: input.filename }),
            toSeconds(nowMs),
          );
          const grantedAt = isoFromMillis(nowMs);
          yield* Effect.forEach(input.grants ?? [], (grant) =>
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
                grantedAt,
              ],
            ),
          );
          return { draft: doc, missing: [] };
        }),
      );
    }),
  );

/** Recount the rows that name a blob. */
export const refreshRefCount = (db: Db, sha256: string): Effect.Effect<void, StorageError> =>
  Effect.asVoid(
    db.run(`UPDATE content_blobs SET ref_count = ${REF_COUNT_SQL} WHERE sha256 = ?`, [
      sha256,
      sha256,
      sha256,
      sha256,
    ]),
  );

// --- Trash --------------------------------------------------------------------------------------

interface DraftRowState {
  readonly trashed_at: number | bigint | null;
  readonly expires_at: number | bigint | null;
}

/** A draft of this account, in the trash or out of it (and soft-deleted when `includeDeleted`). */
const ownedAny = (
  ctx: DraftsCtx,
  ref: string,
  accountId: string,
  includeDeleted = false,
): Effect.Effect<Doc, StorageError | NotFoundError> =>
  Effect.gen(function* () {
    const draft = yield* resolveDraft(ctx.db, ref, true);
    if (
      draft === undefined ||
      (!includeDeleted && truthy(draft["deletedAt"])) ||
      accountOf(draft) !== accountId
    ) {
      return yield* new NotFoundError({ message: "Draft not found." });
    }
    return draft;
  });

/** Move a draft to the trash. A second call changes nothing. */
export const trashDraft = (
  ctx: DraftsCtx,
  accountId: string,
  ref: string,
): Effect.Effect<Doc, StoreError> =>
  ctx.writeLock.withPermit(
    ctx.db.tx(
      Effect.gen(function* () {
        const draft = yield* ownedAny(ctx, ref, accountId);
        const state = yield* ctx.db.get<DraftRowState>(
          "SELECT trashed_at, expires_at FROM drafts WHERE draft_id = ?",
          [draftIdOf(draft)],
        );
        if (state?.trashed_at !== null && state?.trashed_at !== undefined) {
          return draft;
        }
        return yield* markTrashed(ctx.db, draft);
      }),
    ),
  );

const markTrashed = (db: Db, draft: Doc): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const trashed: Doc = { ...draft, trashedAt: isoFromMillis(nowMs) };
    yield* db.run(
      "UPDATE drafts SET trashed_at = ?, doc = ?, repo_label = ?, visibility = ?, workspace = ?" +
        " WHERE draft_id = ?",
      [
        toSeconds(nowMs),
        docJson(trashed),
        textOrNull(repoLabelOf(trashed)),
        textOrNull(trashed["visibility"]),
        textOrNull(trashed["workspace"]),
        draftIdOf(draft),
      ],
    );
    return trashed;
  });

/** Take a draft out of the trash. Its custom URL must still be free. */
export const restoreDraft = (
  ctx: DraftsCtx,
  accountId: string,
  ref: string,
): Effect.Effect<Doc, StoreError> =>
  ctx.writeLock.withPermit(
    ctx.db.tx(
      Effect.gen(function* () {
        const draft = yield* ownedAny(ctx, ref, accountId);
        const state = yield* ctx.db.get<DraftRowState>(
          "SELECT trashed_at, expires_at FROM drafts WHERE draft_id = ?",
          [draftIdOf(draft)],
        );
        if (state?.trashed_at === null || state?.trashed_at === undefined) {
          return draft;
        }
        const slug = asString(draft["slug"]);
        const owner = slug === undefined ? undefined : yield* findBySlug(ctx.db, slug);
        if (owner !== undefined && draftIdOf(owner) !== draftIdOf(draft)) {
          return yield* new ConflictError({
            message: `The custom URL "${slug}" now names another draft.`,
            code: "slug_taken",
          });
        }
        const now = yield* nowSeconds;
        // A restored draft whose expiry has passed would vanish again at once: it keeps no expiry.
        const lapsed = state.expires_at !== null && Number(state.expires_at) <= now;
        const restored: Doc = { ...draft };
        delete restored["trashedAt"];
        if (lapsed) {
          delete restored["expiresAt"];
        }
        yield* ctx.db.run(
          "UPDATE drafts SET trashed_at = NULL, expires_at = CASE WHEN ? THEN NULL ELSE expires_at END," +
            " doc = ?, repo_label = ?, visibility = ?, workspace = ? WHERE draft_id = ?",
          [
            lapsed ? 1 : 0,
            docJson(restored),
            textOrNull(repoLabelOf(restored)),
            textOrNull(restored["visibility"]),
            textOrNull(restored["workspace"]),
            draftIdOf(draft),
          ],
        );
        return restored;
      }),
    ),
  );

/** Delete a draft for good: its rows, its page objects, and one reference to each blob. */
export const purgeDraft = (
  ctx: DraftsCtx,
  limits: ContentLimits,
  accountId: string,
  ref: string,
): Effect.Effect<Doc, StoreError> =>
  ctx.writeLock.withPermit(
    Effect.gen(function* () {
      const draft = yield* ownedAny(ctx, ref, accountId, true);
      yield* removeDraft(ctx, limits, draft);
      return draft;
    }),
  );

interface DeletedDraftRow {
  readonly account_id: string;
  readonly slug: string | null;
  readonly title: string | null;
  readonly visibility: string | null;
  readonly workspace: string | null;
  readonly artifact_type: string | null;
}

/**
 * Append a `draft.delete` event for an artifact draft, with the access it held (owner, visibility,
 * workspace, type and every grant). It reads the grants first, so the snapshot is never empty by
 * the time `draft_grants` is cleared. A plain file draft has no artifact history and records none.
 * It runs inside the caller's transaction, so the snapshot and the delete commit together.
 */
const recordDeletion = (db: Db, draftId: string): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const row = yield* db.get<DeletedDraftRow>(
      "SELECT account_id, slug, title, visibility, workspace, artifact_type FROM drafts" +
        " WHERE draft_id = ?",
      [draftId],
    );
    if (row === undefined || row.artifact_type === null) {
      return;
    }
    const grants = yield* listGrants(db, draftId);
    // `artifact_events.created_at` is Unix milliseconds, as `logEvent` writes it.
    const now = yield* Clock.currentTimeMillis;
    yield* db.run(
      "INSERT INTO artifact_events (draft_id, kind, path, actor, payload_json, created_at)" +
        " VALUES (?, 'draft.delete', NULL, NULL, ?, ?)",
      [
        draftId,
        JSON.stringify({
          was: {
            draftId,
            slug: row.slug,
            title: row.title,
            accountId: row.account_id,
            visibility: row.visibility,
            workspace: row.workspace,
            artifactType: row.artifact_type,
            grants,
          },
        }),
        now,
      ],
    );
  });

const removeDraft = (
  ctx: DraftsCtx,
  limits: ContentLimits,
  draft: Doc,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const draftId = draftIdOf(draft);
    const objects = (yield* ctx.blobs.list).filter((item) =>
      item.key.startsWith(`${ctx.blobs.base}/${draftId}/`),
    );
    const now = yield* nowSeconds;
    yield* ctx.db.tx(
      Effect.gen(function* () {
        const shas = (yield* ctx.db.all<{ readonly sha256: string }>(
          "SELECT sha256 FROM drafts WHERE draft_id = ? AND sha256 IS NOT NULL" +
            " UNION SELECT sha256 FROM draft_assets WHERE draft_id = ?" +
            " UNION SELECT sha256 FROM draft_derivatives WHERE draft_id = ?",
          [draftId, draftId, draftId],
        )).map((row) => row.sha256);
        // The access a draft had must outlive it: record who could reach it BEFORE the grant rows go.
        yield* recordDeletion(ctx.db, draftId);
        yield* Effect.forEach(
          [
            "DELETE FROM draft_search WHERE draft_id = ?",
            "DELETE FROM asset_search WHERE draft_id = ?",
            "DELETE FROM asset_name_trigram WHERE draft_id = ?",
            "DELETE FROM draft_grants WHERE draft_id = ?",
            "DELETE FROM ingest_jobs WHERE draft_id = ?",
            "DELETE FROM drafts WHERE draft_id = ?",
          ],
          (sql) => ctx.db.run(sql, [draftId]),
          { discard: true },
        );
        yield* Effect.forEach(
          shas,
          (sha256) =>
            Effect.gen(function* () {
              yield* refreshRefCount(ctx.db, sha256);
              yield* ctx.db.run(
                "UPDATE content_blobs SET leased_until = MAX(leased_until, ?)" +
                  " WHERE sha256 = ? AND ref_count = 0",
                [now + limits.blobGcGraceSeconds, sha256],
              );
            }),
          { discard: true },
        );
      }),
    );
    yield* Effect.forEach(objects, (item) => Effect.ignore(ctx.blobs.deleteBytes(item.key)), {
      discard: true,
    });
  });

// --- Sweep --------------------------------------------------------------------------------------

export interface SweepResult {
  readonly expired: number;
  readonly purged: number;
  readonly blobs: number;
  readonly sessions: number;
}

/**
 * One pass of housekeeping. It trashes expired drafts (after `onExpire` revokes their public
 * links), purges drafts that stayed in the trash past the retention, drops stale upload sessions
 * and removes blobs that nothing names and no lease holds.
 */
export const sweep = (
  ctx: DraftsCtx,
  limits: ContentLimits,
  onExpire: (draftId: string) => Effect.Effect<void>,
): Effect.Effect<SweepResult, StorageError> =>
  Effect.gen(function* () {
    const now = yield* nowSeconds;
    yield* ctx.db.run(
      "DELETE FROM meta_extra WHERE key GLOB 'blob-lease:*' AND CAST(value AS INTEGER) <= ?",
      [now],
    );
    const expiring = yield* ctx.db.all<{ readonly doc: string }>(
      "SELECT doc FROM drafts WHERE expires_at IS NOT NULL AND expires_at <= ?" +
        " AND trashed_at IS NULL AND deleted_at IS NULL",
      [now],
    );
    let expired = 0;
    for (const row of expiring) {
      const draft = yield* decodeDraft(row.doc);
      yield* onExpire(draftIdOf(draft));
      yield* ctx.writeLock.withPermit(
        ctx.db.tx(
          Effect.gen(function* () {
            const live = yield* ctx.db.get(
              "SELECT 1 AS found FROM drafts WHERE draft_id = ? AND trashed_at IS NULL",
              [draftIdOf(draft)],
            );
            if (live !== undefined) {
              yield* markTrashed(ctx.db, draft);
            }
          }),
        ),
      );
      expired += 1;
    }
    const cutoff = now - limits.trashRetentionDays * 86_400;
    const stale = yield* ctx.db.all<{ readonly doc: string }>(
      "SELECT doc FROM drafts WHERE trashed_at IS NOT NULL AND trashed_at <= ?",
      [cutoff],
    );
    let purged = 0;
    for (const row of stale) {
      const draft = yield* decodeDraft(row.doc);
      const removed = yield* ctx.writeLock.withPermit(
        Effect.gen(function* () {
          const stillStale = yield* ctx.db.get(
            "SELECT 1 AS found FROM drafts WHERE draft_id = ? AND trashed_at IS NOT NULL AND trashed_at <= ?",
            [draftIdOf(draft), cutoff],
          );
          if (stillStale === undefined) {
            return false;
          }
          yield* removeDraft(ctx, limits, draft);
          return true;
        }),
      );
      if (removed) {
        purged += 1;
      }
    }
    const sessions = yield* dropStaleSessions(ctx, now);
    const blobs = yield* collectGarbage(ctx, now);
    return { expired, purged, blobs, sessions };
  });

const dropStaleSessions = (ctx: DraftsCtx, now: number): Effect.Effect<number, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* ctx.db.all<SessionRow>(
      "SELECT * FROM upload_sessions WHERE expires_at <= ?",
      [now],
    );
    for (const row of rows) {
      const parts = yield* partsOf(row);
      yield* dropSession(
        ctx,
        row.id,
        parts.map((part) => partKey(row.id, part.index)),
      );
    }
    return rows.length;
  });

/**
 * Remove the blobs nothing names. Each one is taken out of reach first, so a failed row delete
 * puts it back, and the recount under the writer lock keeps a fresh reference safe.
 */
const collectGarbage = (ctx: DraftsCtx, now: number): Effect.Effect<number, StorageError> =>
  Effect.gen(function* () {
    const candidates = yield* ctx.db.all<{ readonly sha256: string }>(
      "SELECT sha256 FROM content_blobs WHERE ref_count = 0 AND leased_until < ?",
      [now],
    );
    let removed = 0;
    for (const candidate of candidates) {
      const gone = yield* ctx.writeLock.withPermit(
        Effect.gen(function* () {
          const free = yield* ctx.db.get(
            `SELECT 1 AS found FROM content_blobs WHERE sha256 = ? AND leased_until < ? AND ${REF_COUNT_SQL} = 0`,
            [candidate.sha256, now, candidate.sha256, candidate.sha256, candidate.sha256],
          );
          if (free === undefined) {
            return false;
          }
          const held = yield* ctx.blobs.hold(blobKey(candidate.sha256));
          yield* ctx.db
            .run("DELETE FROM content_blobs WHERE sha256 = ?", [candidate.sha256])
            .pipe(
              Effect.tapError(() =>
                held === undefined ? Effect.void : Effect.ignore(held.restore),
              ),
            );
          if (held !== undefined) {
            yield* held.discard;
          }
          return true;
        }),
      );
      removed += gone ? 1 : 0;
    }
    return removed;
  });
