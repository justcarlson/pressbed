/**
 * The ingest routes: how a worker claims jobs and hands back what it found.
 *
 *   POST /api/ingest/claim                                claim up to `limit` jobs
 *   POST /api/ingest/heartbeat                            keep the lease of a running job
 *   POST /api/ingest/complete                             finish a job with its result
 *   PUT  /api/ingest/derivatives/<draft>/<kind>           upload a poster, thumb, shot or card;
 *                                                         X-Pressbed-Job and X-Pressbed-Worker
 *                                                         name the running job and its holder
 *   GET  /api/ingest/jobs/<id>/source[?path=<rel>]        stream the source of a running job
 *   GET  /api/ingest/status                               job counts and active workers
 *   POST /api/drafts/<ref>/reindex                        queue a fresh set of jobs
 *
 * Every route but `status` needs a `worker` key (`scope.ts` refuses every other scope). `status`
 * takes a key of any scope and a browser session.
 */
import { Effect } from "effect";
import { blobKey } from "../../store/blob-store.ts";
import { MAX_DERIVATIVE_BYTES, isDerivativeKind } from "../../store/ingest.ts";
import type { ByteRange } from "../../store/blob-store.ts";
import { PermissionDenied } from "../../store/errors.ts";
import type { StoreError } from "../../store/errors.ts";
import { canPublish, draftRole } from "../../store/rbac.ts";
import { asDoc, asInt, asString, asStringArray } from "../../store/util.ts";
import { readLargeJsonBody } from "../body.ts";
import type { Ctx, Early, Header, Reply, Who } from "../context.ts";
import { parseRange } from "../range.ts";
import { failJson, json, jsonError, queryValues, unauthorized } from "../reply.ts";
import {
  apiIdentity,
  asGrant,
  asIdentity,
  auditEvent,
  gateDraft,
  session,
  withRoles,
} from "../session.ts";
import { siteLinkOf } from "../site.ts";
import { limitsOf } from "./files.ts";

const INGEST_JSON_BYTES = 8 * 1024 * 1024;
const WORKER_ID_RE = /^[A-Za-z0-9._:@-]{1,64}$/u;
const JOB_ID_RE = /^[A-Za-z0-9]{8,64}$/u;
const DERIVATIVE_RE = /^\/api\/ingest\/derivatives\/([A-Za-z0-9-]{2,40})\/([a-z_]{3,16})$/u;
const SOURCE_RE = /^\/api\/ingest\/jobs\/([A-Za-z0-9]{8,64})\/source$/u;

/** True for a path of the ingest routes. */
export const isIngestRoute = (path: string): boolean => path.startsWith("/api/ingest/");

const workerIdOf = (value: unknown): string | undefined =>
  typeof value === "string" && WORKER_ID_RE.test(value) ? value : undefined;

const jobIdOf = (value: unknown): string | undefined =>
  typeof value === "string" && JOB_ID_RE.test(value) ? value : undefined;

/** A whole number header, or `undefined` when it is absent or not one. */
const numberHeader = (ctx: Ctx, name: string): number | undefined => {
  const value = ctx.header(name);
  return value !== undefined && /^[0-9]{1,9}$/u.test(value)
    ? Number.parseInt(value, 10)
    : undefined;
};

// --- Claim, heartbeat, complete -----------------------------------------------------------------

const claimRoute = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const payload = yield* readLargeJsonBody(ctx, { allowEmpty: true, maxBytes: 4096 });
    const workerId = workerIdOf(payload["workerId"]) ?? "worker";
    const asked = asInt(payload["limit"]) ?? 1;
    const claimed = yield* ctx.shared.store.claimJobs(workerId, Math.max(1, Math.min(10, asked)));
    const jobs = yield* Effect.forEach(claimed, (job) =>
      Effect.gen(function* () {
        const link = job.step === "site_shot" ? yield* siteLinkOf(ctx, job.draft) : undefined;
        return {
          jobId: job.jobId,
          draftId: job.draftId,
          version: job.version,
          step: job.step,
          kind: job.kind,
          title: job.title,
          slug: job.slug,
          filename: job.filename,
          mimeType: job.mimeType,
          sha256: job.sha256,
          sizeBytes: job.sizeBytes,
          mediaMeta: job.mediaMeta,
          transcript: job.transcript,
          autoSummary: job.autoSummary,
          siteUrl: link?.siteUrl ?? null,
          sourceUrl: `/api/ingest/jobs/${job.jobId}/source`,
        };
      }),
    );
    return json(200, { ok: true, jobs });
  });

const heartbeatRoute = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const payload = yield* readLargeJsonBody(ctx, { maxBytes: 4096 });
    const jobId = jobIdOf(payload["jobId"]);
    if (jobId === undefined) {
      return yield* failJson(422, "jobId is required.");
    }
    const beat = yield* ctx.shared.store.heartbeatJob(jobId, workerIdOf(payload["workerId"]));
    return json(200, { ok: true, ...beat });
  });

const STATUSES = ["done", "skipped", "failed"] as const;

const completeRoute = (ctx: Ctx, who: Who): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const payload = yield* readLargeJsonBody(ctx, { maxBytes: INGEST_JSON_BYTES });
    const jobId = jobIdOf(payload["jobId"]);
    const status = STATUSES.find((item) => item === payload["status"]);
    if (jobId === undefined || status === undefined) {
      return yield* failJson(422, "jobId and a status of done, skipped or failed are required.");
    }
    const meta = payload["mediaMeta"];
    if (meta !== undefined && meta !== null && asDoc(meta) === undefined) {
      return yield* failJson(422, "mediaMeta must be an object.");
    }
    for (const key of ["transcript", "autoSummary", "error"]) {
      const value = payload[key];
      if (value !== undefined && value !== null && typeof value !== "string") {
        return yield* failJson(422, `${key} must be text.`);
      }
    }
    const names = payload["filenames"];
    if (names !== undefined && names !== null && !Array.isArray(names)) {
      return yield* failJson(422, "filenames must be a list of text.");
    }
    const done = yield* ctx.shared.store.completeJob({
      jobId,
      workerId: workerIdOf(payload["workerId"]),
      status,
      error: asString(payload["error"]),
      mediaMeta: asDoc(meta),
      transcript: asString(payload["transcript"]),
      autoSummary: asString(payload["autoSummary"]),
      filenames: Array.isArray(names) ? asStringArray(names) : undefined,
    });
    yield* auditEvent(ctx, "ingest.complete", who, "draft", done.draftId, {
      detail: { action: status, step_count: done.pipelineTotal },
    });
    return json(200, { ok: true, ...done });
  });

// --- Derivatives and source ---------------------------------------------------------------------

const derivativeRoute = (
  ctx: Ctx,
  who: Who,
  ref: string,
  kind: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    if (!isDerivativeKind(kind)) {
      return yield* failJson(422, "kind must be poster, thumb, site_shot or zip_card.");
    }
    if (ctx.bodyStream === undefined) {
      return yield* failJson(501, "This host cannot stream uploads.");
    }
    const length = ctx.header("Content-Length");
    if (length !== undefined && /^[0-9]{1,15}$/u.test(length)) {
      if (Number.parseInt(length, 10) > MAX_DERIVATIVE_BYTES) {
        return yield* failJson(413, "The derivative is larger than 16 MiB.");
      }
    }
    const jobId = jobIdOf(ctx.header("X-Pressbed-Job"));
    const workerId = workerIdOf(ctx.header("X-Pressbed-Worker"));
    if (jobId === undefined || workerId === undefined) {
      return yield* failJson(422, "X-Pressbed-Job and X-Pressbed-Worker are required.");
    }
    const stored = yield* ctx.shared.store.putDerivative(limitsOf(ctx), {
      ref: ref.toLowerCase(),
      kind,
      jobId,
      workerId,
      body: ctx.bodyStream,
      mimeType: ctx.header("Content-Type"),
      width: numberHeader(ctx, "X-Pressbed-Width"),
      height: numberHeader(ctx, "X-Pressbed-Height"),
    });
    yield* auditEvent(ctx, "ingest.derivative", who, "draft", stored.draftId, {
      detail: { action: kind },
    });
    return json(200, { ok: true, ...stored });
  });

const sourceRoute = (ctx: Ctx, jobId: string): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const path = queryValues(ctx.query)["path"];
    const source = yield* store.jobSource(jobId, path === "" ? undefined : path);
    if (source === undefined) {
      return jsonError(404, "No such running job source.");
    }
    const key = blobKey(source.sha256);
    const stored = yield* store.blobs.head(key);
    if (stored === undefined) {
      return jsonError(404, "The source blob is gone.");
    }
    const size = stored.size;
    const etag = `"${source.sha256}"`;
    const base: Array<Header> = [
      ["Content-Type", source.mimeType],
      ["X-Content-Type-Options", "nosniff"],
      ["Accept-Ranges", "bytes"],
      ["ETag", etag],
      ["Cache-Control", "no-store"],
    ];
    const ifRange = ctx.header("If-Range");
    const ask =
      ifRange !== undefined && ifRange !== etag
        ? ({ kind: "none" } as const)
        : parseRange(ctx.header("Range"), size);
    if (ask.kind === "unsatisfiable") {
      return {
        status: 416,
        headers: [...base, ["Content-Range", `bytes */${size}`], ["Content-Length", "0"]],
        body: new Uint8Array(),
      };
    }
    const range: ByteRange | undefined =
      ask.kind === "range" ? { start: ask.start, end: ask.end } : undefined;
    const length = range === undefined ? size : range.end - range.start + 1;
    const headers: Array<Header> = [...base];
    if (range !== undefined) {
      headers.push(["Content-Range", `bytes ${range.start}-${range.end}/${size}`]);
    }
    headers.push(["Content-Length", String(length)]);
    const status = range === undefined ? 200 : 206;
    if (ctx.isHead || length === 0) {
      return { status, headers, body: new Uint8Array() };
    }
    const stream = yield* store.blobs.getStream(key, range);
    return stream === undefined
      ? jsonError(404, "The source blob is gone.")
      : { status, headers, stream };
  });

// --- Entry --------------------------------------------------------------------------------------

/** One `/api/ingest/...` request. */
export const ingestApi = (
  ctx: Ctx,
  method: string,
  path: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const keyed = yield* apiIdentity(ctx);
    if (path === "/api/ingest/status" && (method === "GET" || method === "HEAD")) {
      const who = keyed ?? (yield* session(ctx));
      if (who === undefined) {
        return unauthorized();
      }
      const status = yield* store.ingestStatus();
      return json(200, { ok: true, ...status });
    }
    if (keyed === undefined) {
      return unauthorized();
    }
    if (keyed["apiKeyScope"] !== "worker") {
      return yield* new PermissionDenied({ message: "Ingest routes need a worker key." });
    }
    if (method === "POST" && path === "/api/ingest/claim") {
      return yield* claimRoute(ctx);
    }
    if (method === "POST" && path === "/api/ingest/heartbeat") {
      return yield* heartbeatRoute(ctx);
    }
    if (method === "POST" && path === "/api/ingest/complete") {
      return yield* completeRoute(ctx, keyed);
    }
    const derivative = DERIVATIVE_RE.exec(path);
    if (method === "PUT" && derivative !== null) {
      return yield* derivativeRoute(ctx, keyed, derivative[1] ?? "", derivative[2] ?? "");
    }
    const source = SOURCE_RE.exec(path);
    if ((method === "GET" || method === "HEAD") && source !== null) {
      return yield* sourceRoute(ctx, source[1] ?? "");
    }
    return jsonError(404, "Not found.");
  });

const EDIT_ROLES: ReadonlyArray<string> = ["owner", "admin", "editor"];

/** `POST /api/drafts/<ref>/reindex`: an owner, an admin or an editor who may publish. */
export const reindexRoute = (
  ctx: Ctx,
  who: Who,
  ref: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const identity = asIdentity(who);
    if (identity === null || !canPublish(identity, config.auth)) {
      return yield* new PermissionDenied({ message: "You cannot reindex drafts." });
    }
    const gate = yield* gateDraft(ctx, ref.toLowerCase(), true);
    const grants = (yield* store.listGrants(String(gate.draft["draftId"]))).map(asGrant);
    const roles = yield* withRoles(ctx, who);
    const role = draftRole(asIdentity(roles), gate.draft, grants, config.auth);
    if (role === null || !EDIT_ROLES.includes(role)) {
      return yield* new PermissionDenied({ message: "You cannot reindex this draft." });
    }
    const queued = yield* store.reindexDraft(ref.toLowerCase());
    yield* auditEvent(ctx, "draft.change", who, "draft", queued.draftId, {
      detail: { action: "reindex" },
    });
    return json(200, { ok: true, ...queued });
  });
