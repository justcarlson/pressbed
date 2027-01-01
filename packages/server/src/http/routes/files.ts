/**
 * File and media routes of the management API.
 *
 *   POST /api/blobs/check                         which blobs the store holds
 *   PUT  /api/blobs/<sha256>                      one streamed blob
 *   POST /api/uploads/sessions                    open a resumable upload
 *   PUT  /api/uploads/sessions/<id>/parts/<n>     one part (8 MiB)
 *   POST /api/uploads/sessions/<id>/complete      join the parts into one blob
 *   POST /api/files                               commit a stored blob as a file draft
 *   POST /api/sites                               commit a manifest of stored blobs as a site draft
 *   GET  /api/drafts/<ref>/files                  the files of a site or the entries of a ZIP, in pages
 *   GET  /api/drafts/<ref>/pipeline               the pipeline status the viewer polls (reader gate)
 *   GET  /api/drafts/<ref>/site-url               a fresh capability link for a site draft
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
import { draftKind, publicDraft } from "../../store/drafts.ts";
import { asDoc, asString } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { MAX_SITE_MANIFEST_BYTES, readControlBody, readLargeJsonBody } from "../body.ts";
import type { ServerConfig } from "../config.ts";
import { stop } from "../context.ts";
import type { Ctx, Early, Reply, Who } from "../context.ts";
import { failJson, json, jsonError, prefixOf, queryValues, rateLimited } from "../reply.ts";
import { asIdentity, auditEvent, gateDraft } from "../session.ts";
import { siteLinkOf } from "../site.ts";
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
      isolated: ctx.shared.config.auth.policy.personal !== undefined,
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
    const assets = yield* store.assetView(commit.draft, ctx.baseUrl);
    return json(201, {
      ok: true,
      draft: { ...publicDraft(commit.draft, ctx.baseUrl, 1), ...assets },
    });
  });

const SITE_FILES_RE = /^\/api\/drafts\/([A-Za-z0-9-]{2,40})\/files$/;
const PIPELINE_RE = /^\/api\/drafts\/([A-Za-z0-9-]{2,40})\/pipeline$/;
const SITE_URL_RE = /^\/api\/drafts\/([A-Za-z0-9-]{2,40})\/site-url$/;
const DEFAULT_FILE_PAGE = 64;
const MAX_FILE_PAGE = 500;

/** The `files` list of a `POST /api/sites` body. */
const manifestOf = (
  payload: Doc,
): Effect.Effect<ReadonlyArray<{ path: string; sha256: string }>, Early> =>
  Effect.gen(function* () {
    const files = payload["files"];
    if (!Array.isArray(files) || files.length === 0) {
      return yield* failJson(422, "files must be a list of { path, sha256 }.");
    }
    const entries: Array<{ path: string; sha256: string }> = [];
    for (const item of files as ReadonlyArray<unknown>) {
      const path = Predicate.isObject(item) ? (item as Doc)["path"] : undefined;
      const sha256 = Predicate.isObject(item) ? (item as Doc)["sha256"] : undefined;
      if (typeof path !== "string" || typeof sha256 !== "string") {
        return yield* failJson(422, "Each file needs a path and a sha256.");
      }
      entries.push({ path, sha256 });
    }
    return entries;
  });

const commitSiteRoute = (
  ctx: Ctx,
  who: Who,
  accountId: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const payload = yield* readLargeJsonBody(ctx, { maxBytes: MAX_SITE_MANIFEST_BYTES });
    const entries = yield* manifestOf(payload);
    const expiresAt = yield* expiryOf(payload["expiresAt"]);
    const sharing = yield* uploadSharing(ctx, who, payload, who, true).pipe(
      Effect.catchTag("MetadataInvalid", () => failJson(400, "Upload metadata is invalid.")),
    );
    const text = (key: string): string | null => asString(payload[key]) ?? null;
    const commit = yield* store.commitSite({
      isolated: ctx.shared.config.auth.policy.personal !== undefined,
      accountId,
      entries,
      entry: text("entry"),
      title: text("title"),
      description: text("description"),
      slug: text("slug"),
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
        kind: "site",
        fileCount: commit.fileCount,
        ...(sharing.workspace === undefined ? {} : { workspace: sharing.workspace }),
        ...(sharing.visibility === undefined ? {} : { visibility: sharing.visibility }),
      },
    });
    for (const grant of sharing.grants ?? []) {
      yield* auditEvent(ctx, "sharing.grant", who, "draft", draftId, {
        detail: { type: grant.type, value: grant.value, role: grant.role },
      });
    }
    const link = yield* siteLinkOf(ctx, commit.draft);
    const assets = yield* store.assetView(commit.draft, ctx.baseUrl);
    return json(201, {
      ok: true,
      draft: { ...publicDraft(commit.draft, ctx.baseUrl, 1), ...assets },
      fileCount: commit.fileCount,
      ...(link === undefined ? {} : { siteUrl: link.siteUrl }),
    });
  });

/** A non-negative integer query value, or the default when absent. */
const queryInt = (
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): Effect.Effect<number, Early> => {
  if (value === undefined || value === "") {
    return Effect.succeed(fallback);
  }
  const parsed = /^[0-9]{1,9}$/.test(value) ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isNaN(parsed) || parsed < min
    ? failJson(422, "offset and limit must be whole numbers in range.")
    : Effect.succeed(Math.min(parsed, max));
};

const siteVersion = (draft: Doc): number => {
  const value = draft["latestVersionNumber"];
  return typeof value === "number" && Number.isInteger(value) ? value : 1;
};

const siteFilesRoute = (ctx: Ctx, ref: string): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const gate = yield* gateDraft(ctx, ref.toLowerCase(), true);
    const kind = draftKind(gate.draft);
    if (kind === "doc") {
      return jsonError(422, "This draft has no file list.");
    }
    const query = queryValues(ctx.query);
    const offset = yield* queryInt(query["offset"], 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = yield* queryInt(query["limit"], DEFAULT_FILE_PAGE, 1, MAX_FILE_PAGE);
    const draftId = String(gate.draft["draftId"]);
    // A site lists its stored files. A ZIP lists the entry names its probe kept.
    const page =
      kind === "site"
        ? yield* ctx.shared.store.listSiteFiles(draftId, siteVersion(gate.draft), offset, limit)
        : yield* ctx.shared.store.listArchiveEntries(draftId, offset, limit);
    return page === undefined
      ? jsonError(422, "This draft is not a site or a ZIP file.")
      : json(200, { ok: true, total: page.total, offset, limit, files: page.files });
  });

/**
 * What the viewer polls while the pipeline works. It holds the same reader gate as the `/f/<ref>`
 * page, so a viewer or editor grant sees it too, and it returns only what the page shows.
 */
const pipelineRoute = (ctx: Ctx, ref: string): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const gate = yield* gateDraft(ctx, ref.toLowerCase(), true);
    const { store, baseUrl } = { store: ctx.shared.store, baseUrl: ctx.baseUrl };
    const draftId = String(gate.draft["draftId"]);
    const detail = yield* store.draftDetailAny(draftId, baseUrl);
    const shown = yield* store.cardOf(detail["draft"] as Doc, baseUrl);
    const derived = asDoc(shown["derivatives"]) ?? {};
    const name = asString(gate.draft["slug"]) || draftId;
    const prefix = prefixOf(baseUrl);
    const derivatives: Record<string, { readonly url: string }> = {};
    for (const kind of ["poster", "thumb", "site_shot"]) {
      if (kind in derived) {
        derivatives[kind] = { url: `${prefix}/f/${name}/derivatives/${kind}` };
      }
    }
    const count = (value: unknown): number =>
      typeof value === "number" && Number.isFinite(value) ? value : 0;
    return json(200, {
      ok: true,
      draft: {
        pipelineStatus: asString(shown["pipelineStatus"]) ?? "",
        pipelineDone: count(shown["pipelineDone"]),
        pipelineTotal: count(shown["pipelineTotal"]),
        autoSummary: asString(shown["autoSummary"]) ?? "",
        transcript: asString(shown["transcript"]) ?? "",
        derivatives,
      },
    });
  });

const siteUrlRoute = (ctx: Ctx, ref: string): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const gate = yield* gateDraft(ctx, ref.toLowerCase(), true);
    if (draftKind(gate.draft) !== "site") {
      return jsonError(422, "This draft is not a site.");
    }
    const link = yield* siteLinkOf(ctx, gate.draft);
    return link === undefined
      ? jsonError(404, "No site link: the site base URL is not set.")
      : json(200, { ok: true, siteUrl: link.siteUrl, expiresAt: link.expiresAt });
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
    const isolated = ctx.shared.config.auth.policy.personal !== undefined;
    if (method === "POST" && path === "/api/blobs/check") {
      yield* requirePublish(ctx, who);
      const specs = yield* checkBody(yield* readLargeJsonBody(ctx));
      const result = yield* store.checkBlobs(specs, isolated ? accountId : undefined);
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
        isolated ? accountId : undefined,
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
        const stored = yield* store.completeUpload(limits, accountId, id, isolated);
        return json(200, { ok: true, sha256: stored.sha256, sizeBytes: stored.sizeBytes });
      }
      return undefined;
    }
    if (method === "POST" && path === "/api/files") {
      return yield* commitFileRoute(ctx, who, accountId);
    }
    if (method === "POST" && path === "/api/sites") {
      yield* requirePublish(ctx, who);
      yield* countedWrite(ctx, accountId);
      return yield* commitSiteRoute(ctx, who, accountId);
    }
    const siteFiles = SITE_FILES_RE.exec(path);
    if (method === "GET" && siteFiles !== null) {
      return yield* siteFilesRoute(ctx, siteFiles[1] ?? "");
    }
    const pipeline = PIPELINE_RE.exec(path);
    if (method === "GET" && pipeline !== null) {
      return yield* pipelineRoute(ctx, pipeline[1] ?? "");
    }
    const siteUrl = SITE_URL_RE.exec(path);
    if (method === "GET" && siteUrl !== null) {
      return yield* siteUrlRoute(ctx, siteUrl[1] ?? "");
    }
    return undefined;
  });
