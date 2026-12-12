/**
 * File and media routes of the management API.
 *
 *   POST /api/blobs/check                         which blobs the store holds
 *   PUT  /api/blobs/<sha256>                      one streamed blob
 *   POST /api/uploads/sessions                    open a resumable upload
 *   PUT  /api/uploads/sessions/<id>/parts/<n>     one part (8 MiB)
 *   POST /api/uploads/sessions/<id>/complete      join the parts into one blob
 *   POST /api/files                               commit a stored blob as a file draft
 *   POST /api/drafts/<ref>/trash | restore        the trash
 *   DELETE /api/drafts/<ref>/purge                delete for good
 *
 * A route here needs a signed-in caller: `managementApi` checks that before it calls `fileApi`.
 */
import { Clock, Effect, Predicate } from "effect";
import { isSha256 } from "../../store/blob-store.ts";
import type { ContentLimits } from "../../store/assets.ts";
import { InvalidInput, PermissionDenied } from "../../store/errors.ts";
import type { StoreError } from "../../store/errors.ts";
import { canPublish } from "../../store/rbac.ts";
import { publicDraft } from "../../store/drafts.ts";
import { asString } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { readControlBody } from "../body.ts";
import type { ServerConfig } from "../config.ts";
import { stop } from "../context.ts";
import type { Ctx, Early, Reply, Who } from "../context.ts";
import { failJson, json, rateLimited } from "../reply.ts";
import { asIdentity, auditEvent } from "../session.ts";
import { uploadSharing } from "./uploads.ts";

const BLOB_RE = /^\/api\/blobs\/([0-9a-f]{64})$/;
const SESSION_RE =
  /^\/api\/uploads\/sessions\/([A-Za-z0-9_-]{8,64})(?:\/(complete)|\/parts\/(\d{1,5}))?$/;
const MAX_CHECK_BLOBS = 1000;

/** The content limits of a server config. */
export const contentLimits = (config: ServerConfig): ContentLimits => ({
  maxBlobBytes: config.maxBlobBytes,
  storageQuotaBytes: config.storageQuotaBytes,
  blobGcGraceSeconds: config.blobGcGraceSeconds,
  trashRetentionDays: config.trashRetentionDays,
});

/** The content limits of this server. */
export const limitsOf = (ctx: Ctx): ContentLimits => contentLimits(ctx.shared.config);

/** The media type of the request body: no parameters, lower case, or `null`. */
const bodyMime = (ctx: Ctx): string | null => {
  const raw = (ctx.header("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(raw)
    ? raw
    : null;
};

const countedWrite = (ctx: Ctx, accountId: string): Effect.Effect<void, Early> =>
  Effect.flatMap(
    ctx.shared.rateLimiter.allow(`blob:${accountId}`, ctx.shared.config.uploadKeyLimit * 20, 60),
    (wait) => (wait === 0 ? Effect.void : stop(rateLimited(wait))),
  );

/** A body stream, or a 501 for a host that cannot stream. */
const streamOf = (ctx: Ctx): Effect.Effect<ReadableStream<Uint8Array>, Early> =>
  ctx.bodyStream === undefined
    ? failJson(501, "This host cannot stream uploads.")
    : Effect.succeed(ctx.bodyStream);

/** A declared length over the blob limit ends the request before a byte is read. */
const checkLength = (ctx: Ctx, limit: number): Effect.Effect<void, Early> => {
  const header = ctx.header("Content-Length");
  return header !== undefined && /^[0-9]{1,15}$/.test(header) && Number.parseInt(header, 10) > limit
    ? failJson(413, "The upload is larger than the blob limit.")
    : Effect.void;
};

const checkBody = (
  payload: Doc,
): Effect.Effect<ReadonlyArray<{ sha256: string; sizeBytes: number }>, InvalidInput> => {
  const items = payload["blobs"];
  if (!Array.isArray(items) || items.length > MAX_CHECK_BLOBS) {
    return Effect.fail(
      new InvalidInput({ message: `blobs must be a list of at most ${MAX_CHECK_BLOBS}.` }),
    );
  }
  const specs: Array<{ sha256: string; sizeBytes: number }> = [];
  for (const item of items as ReadonlyArray<unknown>) {
    const sha256 = Predicate.isObject(item) ? (item as Doc)["sha256"] : undefined;
    const size = Predicate.isObject(item) ? (item as Doc)["sizeBytes"] : undefined;
    if (
      typeof sha256 !== "string" ||
      !isSha256(sha256) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      return Effect.fail(
        new InvalidInput({ message: "Each blob needs a sha256 and a sizeBytes." }),
      );
    }
    specs.push({ sha256, sizeBytes: size });
  }
  return Effect.succeed(specs);
};

/** `expiresAt`: an ISO time in the future, as Unix seconds. */
const expiryOf = (value: unknown): Effect.Effect<number | null, Early> =>
  Effect.gen(function* () {
    if (value === undefined || value === null) {
      return null;
    }
    const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
    if (Number.isNaN(parsed)) {
      return yield* failJson(422, "expiresAt must be an ISO 8601 time.");
    }
    const now = yield* Clock.currentTimeMillis;
    if (parsed <= now) {
      return yield* failJson(422, "expiresAt must be in the future.");
    }
    return Math.floor(parsed / 1000);
  });

const commitFileRoute = (
  ctx: Ctx,
  who: Who,
  accountId: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const payload = yield* readControlBody(ctx);
    const sha256 = payload["sha256"];
    if (typeof sha256 !== "string" || !isSha256(sha256)) {
      return yield* failJson(422, "sha256 must be 64 lower-case hex characters.");
    }
    const expiresAt = yield* expiryOf(payload["expiresAt"]);
    const sharing = yield* uploadSharing(ctx, who, payload, who, true).pipe(
      Effect.catchTag("MetadataInvalid", () => failJson(400, "Upload metadata is invalid.")),
    );
    const text = (key: string): string | null => asString(payload[key]) ?? null;
    const commit = yield* store.commitFile({
      accountId,
      sha256,
      filename: text("filename"),
      title: text("title"),
      description: text("description"),
      slug: text("slug"),
      mimeType: text("mimeType"),
      tags: payload["tags"] ?? null,
      workspace: sharing.workspace ?? null,
      defaultWorkspace: sharing.defaultWorkspace ?? null,
      visibility: sharing.visibility ?? null,
      grants: sharing.grants ?? null,
      expiresAt,
      agent: ctx.header("X-Pressbed-Agent") ?? null,
      source: ctx.header("X-Pressbed-Source") ?? null,
      baseUrl: ctx.baseUrl,
    });
    if (commit.draft === undefined) {
      return json(409, {
        ok: false,
        code: "missing_blobs",
        error: "Upload the missing blobs, then commit again.",
        missingBlobs: commit.missing,
      });
    }
    const draftId = asString(commit.draft["draftId"]) ?? "";
    yield* auditEvent(ctx, "draft.upload", who, "draft", draftId, {
      detail: {
        created: true,
        version: 1,
        ...(sharing.workspace === undefined ? {} : { workspace: sharing.workspace }),
        ...(sharing.visibility === undefined ? {} : { visibility: sharing.visibility }),
      },
    });
    for (const grant of sharing.grants ?? []) {
      yield* auditEvent(ctx, "sharing.grant", who, "draft", draftId, {
        detail: { type: grant.type, value: grant.value, role: grant.role },
      });
    }
    return json(201, { ok: true, draft: publicDraft(commit.draft, ctx.baseUrl, 1) });
  });

const requirePublish = (ctx: Ctx, who: Who): Effect.Effect<void, PermissionDenied> => {
  const identity = asIdentity(who);
  return identity !== null && canPublish(identity, ctx.shared.config.auth)
    ? Effect.void
    : Effect.fail(new PermissionDenied({ message: "You cannot publish files." }));
};

/** Serve one file API request, or give `undefined` when the path is not one of ours. */
export const fileApi = (
  ctx: Ctx,
  method: string,
  path: string,
  who: Who,
): Effect.Effect<Reply | undefined, Early | StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const accountId = String(who["accountId"]);
    const limits = limitsOf(ctx);
    if (method === "POST" && path === "/api/blobs/check") {
      yield* requirePublish(ctx, who);
      const specs = yield* checkBody(yield* readControlBody(ctx));
      const result = yield* store.checkBlobs(specs);
      return json(200, { ok: true, present: result.present, missing: result.missing });
    }
    const blob = BLOB_RE.exec(path);
    if (blob !== null && method === "PUT") {
      yield* requirePublish(ctx, who);
      yield* countedWrite(ctx, accountId);
      yield* checkLength(ctx, limits.maxBlobBytes);
      const stored = yield* store.putBlob(
        limits,
        blob[1] ?? "",
        yield* streamOf(ctx),
        bodyMime(ctx),
      );
      return json(200, { ok: true, sha256: stored.sha256, sizeBytes: stored.sizeBytes });
    }
    if (method === "POST" && path === "/api/uploads/sessions") {
      yield* requirePublish(ctx, who);
      const payload = yield* readControlBody(ctx);
      const sha256 = payload["sha256"];
      const total = payload["totalBytes"];
      const started = yield* store.createUploadSession(limits, accountId, {
        sha256: typeof sha256 === "string" ? sha256 : undefined,
        mimeType: asString(payload["mimeType"]) ?? null,
        totalBytes: typeof total === "number" ? total : Number.NaN,
      });
      return json(201, { ok: true, ...started });
    }
    const session = SESSION_RE.exec(path);
    if (session !== null) {
      const id = session[1] ?? "";
      if (method === "PUT" && session[3] !== undefined) {
        yield* requirePublish(ctx, who);
        yield* countedWrite(ctx, accountId);
        const part = yield* store.putUploadPart(
          accountId,
          id,
          Number.parseInt(session[3], 10),
          yield* streamOf(ctx),
        );
        return json(200, { ok: true, ...part });
      }
      if (method === "POST" && session[2] === "complete") {
        yield* requirePublish(ctx, who);
        const stored = yield* store.completeUpload(limits, accountId, id);
        return json(200, { ok: true, sha256: stored.sha256, sizeBytes: stored.sizeBytes });
      }
      return undefined;
    }
    if (method === "POST" && path === "/api/files") {
      return yield* commitFileRoute(ctx, who, accountId);
    }
    return undefined;
  });
