/**
 * The ingest queue: a worker claims a job, sends heartbeats, uploads derivatives and completes
 * the job. Every call that changes a row runs under the writer lock.
 *
 * A job of a draft waits for the open jobs before it, so one draft has one live job. A lease that
 * ran out gives the job to the next claim, and a job that used up its tries is `failed`.
 */
import { Clock, Effect } from "effect";
import { registerBlob, refreshRefCount, uploadCeiling } from "./assets.ts";
import type { ContentLimits } from "./assets.ts";
import { LEASE_SECONDS, toSeconds } from "./content.ts";
import type { DraftsCtx } from "./drafts.ts";
import { resolveDraft } from "./drafts.ts";
import { ConflictError, InvalidInput, NotFoundError } from "./errors.ts";
import type { StorageError, StoreError } from "./errors.ts";
import {
  LEASE_TTL_SECONDS,
  MAX_ATTEMPTS,
  enqueueJobs,
  namesText,
  recomputePipeline,
  stepsFor,
  writeAssetIndex,
} from "./ingest-queue.ts";
import type { Doc } from "./util.ts";
import {
  asDoc,
  asInt,
  asString,
  asStringArray,
  cleanText,
  docJson,
  parseJsonOr,
  textOrNull,
  truthy,
} from "./util.ts";

const nowSeconds = Effect.map(Clock.currentTimeMillis, toSeconds);

/** The most bytes of a derivative. */
export const MAX_DERIVATIVE_BYTES = 16 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 1024 * 1024;
const MAX_SUMMARY_CHARS = 4000;
const MAX_ERROR_CHARS = 500;
const MAX_EXTRA_NAMES = 5000;
const MAX_CLAIM = 10;

export const DERIVATIVE_KINDS = ["poster", "thumb", "site_shot", "zip_card", "hero"] as const;
export type DerivativeKind = (typeof DERIVATIVE_KINDS)[number];

const DERIVATIVE_TYPES: Readonly<Record<DerivativeKind, ReadonlyArray<string>>> = {
  poster: ["image/jpeg", "image/png", "image/webp"],
  thumb: ["image/jpeg", "image/png", "image/webp"],
  site_shot: ["image/png", "image/jpeg", "image/webp"],
  zip_card: ["image/svg+xml"],
  hero: ["image/png", "image/jpeg", "image/webp"],
};

export const isDerivativeKind = (value: string): value is DerivativeKind =>
  (DERIVATIVE_KINDS as ReadonlyArray<string>).includes(value);

const invalid = (message: string): Effect.Effect<never, InvalidInput> =>
  Effect.fail(new InvalidInput({ message }));

interface JobRow {
  readonly id: string;
  readonly draft_id: string;
  readonly version: number | bigint;
  readonly step: string;
  readonly status: string;
  readonly attempts: number | bigint;
  readonly claimed_by: string | null;
  readonly claimed_at: number | bigint | null;
}

const JOB_COLUMNS = "id, draft_id, version, step, status, attempts, claimed_by, claimed_at";

interface DraftTextRow {
  readonly doc: string;
  readonly kind: string;
  readonly provenance_agent: string | null;
  readonly auto_summary: string | null;
  readonly transcript: string | null;
  readonly media_meta_json: string | null;
}

const DRAFT_TEXT_COLUMNS = "doc, kind, provenance_agent, auto_summary, transcript, media_meta_json";

const metaOf = (text: string | null): Effect.Effect<Doc, StorageError> =>
  Effect.map(parseJsonOr(text, {}, "media metadata"), (value) => asDoc(value) ?? {});

const docOf = (text: string): Effect.Effect<Doc, StorageError> =>
  Effect.map(parseJsonOr(text, {}, "draft"), (value) => asDoc(value) ?? {});

// --- Claim --------------------------------------------------------------------------------------

/** A job as a worker receives it. `draft` is the stored document, for the route. */
export interface ClaimedJob {
  readonly jobId: string;
  readonly draftId: string;
  readonly version: number;
  readonly step: string;
  readonly kind: string;
  readonly title: string | null;
  readonly slug: string | null;
  readonly filename: string | null;
  readonly mimeType: string | null;
  readonly sha256: string | null;
  readonly sizeBytes: number | null;
  readonly mediaMeta: Doc;
  readonly transcript: string | null;
  readonly autoSummary: string | null;
  readonly draft: Doc;
}

const CLAIMABLE_SQL =
  `SELECT j.${JOB_COLUMNS.split(", ").join(", j.")} FROM ingest_jobs j` +
  " JOIN drafts d ON d.draft_id = j.draft_id" +
  " WHERE d.deleted_at IS NULL AND d.trashed_at IS NULL" +
  " AND (j.status = 'pending' OR (j.status = 'running' AND j.claimed_at < ?))" +
  " AND NOT EXISTS (SELECT 1 FROM ingest_jobs p WHERE p.draft_id = j.draft_id" +
  " AND p.version = j.version AND p.rowid < j.rowid AND p.status IN ('pending', 'running'))" +
  " ORDER BY j.created_at, j.rowid LIMIT ?";

/**
 * Claim up to `limit` jobs for `workerId`. A job whose lease ran out counts as open again, unless
 * it already used `MAX_ATTEMPTS` tries: that one is `failed` and nobody gets it.
 */
export const claimJobs = (
  ctx: DraftsCtx,
  workerId: string,
  limit: number,
): Effect.Effect<ReadonlyArray<ClaimedJob>, StoreError> =>
  ctx.writeLock.withPermit(
    ctx.db.tx(
      Effect.gen(function* () {
        const now = yield* nowSeconds;
        const stale = now - LEASE_TTL_SECONDS;
        const spent = yield* ctx.db.all<JobRow>(
          `SELECT ${JOB_COLUMNS} FROM ingest_jobs WHERE status = 'running' AND claimed_at < ?` +
            " AND attempts >= ?",
          [stale, MAX_ATTEMPTS],
        );
        for (const job of spent) {
          yield* ctx.db.run(
            "UPDATE ingest_jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
            ["The lease ran out after the last try.", now, job.id],
          );
          yield* recomputePipeline(ctx.db, job.draft_id, Number(job.version));
        }
        const rows = yield* ctx.db.all<JobRow>(CLAIMABLE_SQL, [
          stale,
          Math.max(1, Math.min(MAX_CLAIM, limit)),
        ]);
        const claimed: Array<ClaimedJob> = [];
        for (const job of rows) {
          yield* ctx.db.run(
            "UPDATE ingest_jobs SET status = 'running', attempts = attempts + 1, error = NULL," +
              " claimed_by = ?, claimed_at = ?, updated_at = ? WHERE id = ?",
            [workerId, now, now, job.id],
          );
          yield* recomputePipeline(ctx.db, job.draft_id, Number(job.version));
          const draft = yield* ctx.db.get<DraftTextRow>(
            `SELECT ${DRAFT_TEXT_COLUMNS} FROM drafts WHERE draft_id = ?`,
            [job.draft_id],
          );
          if (draft === undefined) {
            continue;
          }
          const doc = yield* docOf(draft.doc);
          claimed.push({
            jobId: job.id,
            draftId: job.draft_id,
            version: Number(job.version),
            step: job.step,
            kind: draft.kind,
            title: asString(doc["title"]) ?? null,
            slug: asString(doc["slug"]) ?? null,
            filename: asString(doc["filename"]) ?? null,
            mimeType: asString(doc["mimeType"]) ?? null,
            sha256: asString(doc["sha256"]) ?? null,
            sizeBytes: asInt(doc["sizeBytes"]) ?? null,
            mediaMeta: yield* metaOf(draft.media_meta_json),
            transcript: draft.transcript,
            autoSummary: draft.auto_summary,
            draft: doc,
          });
        }
        return claimed;
      }),
    ),
  );

// --- Heartbeat and complete ---------------------------------------------------------------------

/** The running job that `workerId` holds, or a 404 or 409. */
const heldJob = (
  ctx: DraftsCtx,
  jobId: string,
  workerId: string | undefined,
): Effect.Effect<JobRow, StoreError> =>
  Effect.gen(function* () {
    const job = yield* ctx.db.get<JobRow>(`SELECT ${JOB_COLUMNS} FROM ingest_jobs WHERE id = ?`, [
      jobId,
    ]);
    if (job === undefined) {
      return yield* new NotFoundError({ message: "No such job." });
    }
    if (job.status !== "running") {
      return yield* new ConflictError({ message: "The job is not running.", code: "not_running" });
    }
    if (workerId !== undefined && job.claimed_by !== workerId) {
      return yield* new ConflictError({
        message: "Another worker holds this job.",
        code: "claimed_by_other",
      });
    }
    return job;
  });

/** Keep the lease of a running job. */
export const heartbeatJob = (
  ctx: DraftsCtx,
  jobId: string,
  workerId: string | undefined,
): Effect.Effect<{ readonly jobId: string; readonly leaseSeconds: number }, StoreError> =>
  ctx.writeLock.withPermit(
    Effect.gen(function* () {
      const job = yield* heldJob(ctx, jobId, workerId);
      const now = yield* nowSeconds;
      yield* ctx.db.run("UPDATE ingest_jobs SET claimed_at = ?, updated_at = ? WHERE id = ?", [
        now,
        now,
        job.id,
      ]);
      return { jobId: job.id, leaseSeconds: LEASE_TTL_SECONDS };
    }),
  );

export interface CompleteInput {
  readonly jobId: string;
  readonly workerId?: string | undefined;
  readonly status: "done" | "skipped" | "failed";
  readonly error?: string | undefined;
  readonly mediaMeta?: Doc | undefined;
  readonly transcript?: string | undefined;
  readonly autoSummary?: string | undefined;
  readonly filenames?: ReadonlyArray<string> | undefined;
}

export interface Completed {
  readonly jobId: string;
  readonly status: string;
  readonly draftId: string;
  readonly pipelineStatus: string;
  readonly pipelineDone: number;
  readonly pipelineTotal: number;
}

/** The names that one draft puts in the index: its own names, then what workers found. */
const refreshIndex = (ctx: DraftsCtx, draftId: string, version: number) =>
  Effect.gen(function* () {
    const row = yield* ctx.db.get<DraftTextRow>(
      `SELECT ${DRAFT_TEXT_COLUMNS} FROM drafts WHERE draft_id = ?`,
      [draftId],
    );
    if (row === undefined) {
      return;
    }
    const doc = yield* docOf(row.doc);
    const meta = yield* metaOf(row.media_meta_json);
    const paths =
      row.kind === "site"
        ? (yield* ctx.db.all<{ readonly rel_path: string }>(
            "SELECT rel_path FROM draft_assets WHERE draft_id = ? AND version = ?" +
              " ORDER BY rel_path",
            [draftId, version],
          )).map((item) => item.rel_path)
        : [];
    const names = namesText([
      asString(doc["filename"]) ?? "",
      asString(doc["title"]) ?? "",
      ...paths,
      ...asStringArray(meta["filenames"]),
    ]);
    yield* writeAssetIndex(ctx.db, draftId, {
      autoSummary: row.auto_summary,
      transcript: row.transcript,
      agent: row.provenance_agent,
      names,
    });
  });

const cleanNames = (names: ReadonlyArray<string> | undefined): ReadonlyArray<string> =>
  (names ?? [])
    .slice(0, MAX_EXTRA_NAMES)
    .map((name) => name.slice(0, 500))
    .filter((name) => name.trim() !== "");

/** Finish a running job and merge what the worker found into the draft. */
export const completeJob = (
  ctx: DraftsCtx,
  input: CompleteInput,
): Effect.Effect<Completed, StoreError> =>
  ctx.writeLock.withPermit(
    ctx.db.tx(
      Effect.gen(function* () {
        const job = yield* heldJob(ctx, input.jobId, input.workerId);
        const now = yield* nowSeconds;
        const version = Number(job.version);
        const row = yield* ctx.db.get<DraftTextRow>(
          `SELECT ${DRAFT_TEXT_COLUMNS} FROM drafts WHERE draft_id = ?`,
          [job.draft_id],
        );
        if (row === undefined) {
          return yield* new NotFoundError({ message: "The draft is gone." });
        }
        if (input.status !== "failed") {
          const meta = { ...(yield* metaOf(row.media_meta_json)), ...input.mediaMeta };
          const names = cleanNames(input.filenames);
          const merged = names.length > 0 ? { ...meta, filenames: names } : meta;
          yield* ctx.db.run(
            "UPDATE drafts SET media_meta_json = ?, transcript = ?, auto_summary = ?" +
              " WHERE draft_id = ?",
            [
              Object.keys(merged).length === 0 ? null : docJson(merged),
              input.transcript === undefined
                ? row.transcript
                : input.transcript.slice(0, MAX_TRANSCRIPT_CHARS),
              input.autoSummary === undefined
                ? row.auto_summary
                : input.autoSummary.slice(0, MAX_SUMMARY_CHARS),
              job.draft_id,
            ],
          );
        }
        // A reported failure is one try. Until the last try the job goes back to the queue, with
        // its error kept; the claim after it starts a new try. Only the last try ends `failed`.
        const retry = input.status === "failed" && Number(job.attempts) < MAX_ATTEMPTS;
        const stored = retry ? "pending" : input.status;
        yield* ctx.db.run(
          "UPDATE ingest_jobs SET status = ?, error = ?, updated_at = ? WHERE id = ?",
          [
            stored,
            input.status === "failed"
              ? (cleanText(input.error, MAX_ERROR_CHARS) ?? "The worker gave no reason.")
              : null,
            now,
            job.id,
          ],
        );
        yield* recomputePipeline(ctx.db, job.draft_id, version);
        yield* refreshIndex(ctx, job.draft_id, version);
        const counters = yield* ctx.db.get<{
          readonly pipeline_status: string;
          readonly pipeline_done: number | bigint;
          readonly pipeline_total: number | bigint;
        }>("SELECT pipeline_status, pipeline_done, pipeline_total FROM drafts WHERE draft_id = ?", [
          job.draft_id,
        ]);
        return {
          jobId: job.id,
          status: stored,
          draftId: job.draft_id,
          pipelineStatus: counters?.pipeline_status ?? "none",
          pipelineDone: Number(counters?.pipeline_done ?? 0),
          pipelineTotal: Number(counters?.pipeline_total ?? 0),
        };
      }),
    ),
  );

// --- Derivatives --------------------------------------------------------------------------------

export interface DerivativeInput {
  /** The draft of the upload path. It must be the draft of the job. */
  readonly ref: string;
  readonly kind: DerivativeKind;
  /** The running job that this upload belongs to, and the worker that holds its lease. */
  readonly jobId: string;
  readonly workerId: string;
  readonly body: ReadableStream<Uint8Array>;
  readonly mimeType: string | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

export interface StoredDerivative {
  readonly draftId: string;
  readonly version: number;
  readonly kind: DerivativeKind;
  readonly sha256: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

const defaultTypeOf = (kind: DerivativeKind): string => DERIVATIVE_TYPES[kind][0] ?? "image/jpeg";

/** The media type of a derivative upload, checked against its kind. */
export const derivativeType = (
  kind: DerivativeKind,
  header: string | undefined,
): string | undefined => {
  const base = (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "" || base === "application/octet-stream") {
    return defaultTypeOf(kind);
  }
  return DERIVATIVE_TYPES[kind].includes(base) ? base : undefined;
};

/** The derivative kinds that each step makes. A step that is not here makes none. */
const STEP_KINDS: Readonly<Record<string, ReadonlyArray<DerivativeKind>>> = {
  thumb: ["poster", "thumb", "zip_card"],
  site_shot: ["site_shot"],
};

/**
 * The running job that may write `kind` for the draft at `ref`: the worker holds a live lease, the
 * step makes this kind and the draft is neither trashed nor deleted. Anything else is a 409.
 */
const derivativeJob = (
  ctx: DraftsCtx,
  input: Pick<DerivativeInput, "ref" | "kind" | "jobId" | "workerId">,
): Effect.Effect<JobRow, StoreError> =>
  Effect.gen(function* () {
    const job = yield* ctx.db.get<JobRow>(`SELECT ${JOB_COLUMNS} FROM ingest_jobs WHERE id = ?`, [
      input.jobId,
    ]);
    if (job === undefined) {
      return yield* new NotFoundError({ message: "No such job." });
    }
    const now = yield* nowSeconds;
    if (job.status !== "running") {
      return yield* new ConflictError({ message: "The job is not running.", code: "not_running" });
    }
    if (job.claimed_by !== input.workerId) {
      return yield* new ConflictError({
        message: "Another worker holds this job.",
        code: "claimed_by_other",
      });
    }
    if (job.claimed_at === null || Number(job.claimed_at) < now - LEASE_TTL_SECONDS) {
      return yield* new ConflictError({
        message: "The lease of this job ran out.",
        code: "lease_expired",
      });
    }
    if (!(STEP_KINDS[job.step] ?? []).includes(input.kind)) {
      return yield* new ConflictError({
        message: "This job does not make that derivative.",
        code: "wrong_step",
      });
    }
    const live = yield* ctx.db.get(
      "SELECT 1 AS found FROM drafts WHERE draft_id = ? AND deleted_at IS NULL" +
        " AND trashed_at IS NULL",
      [job.draft_id],
    );
    if (live === undefined) {
      return yield* new ConflictError({ message: "The draft is gone.", code: "draft_gone" });
    }
    const draft = yield* resolveDraft(ctx.db, input.ref);
    if (draft === undefined || String(draft["draftId"]) !== job.draft_id) {
      return yield* new ConflictError({
        message: "The job belongs to another draft.",
        code: "wrong_draft",
      });
    }
    return job;
  });

/**
 * Keep a derivative of a job's draft. The job names the draft and the version, and the worker must
 * hold its lease. The body is stored by hash, and a replaced blob loses its count.
 */
export const putDerivative = (
  ctx: DraftsCtx,
  limits: ContentLimits,
  input: DerivativeInput,
): Effect.Effect<StoredDerivative, StoreError> =>
  Effect.gen(function* () {
    // Check before the body is read, so a refused upload stores nothing.
    yield* derivativeJob(ctx, input);
    const mimeType = derivativeType(input.kind, input.mimeType);
    if (mimeType === undefined) {
      return yield* invalid("This derivative kind does not take that content type.");
    }
    const ceiling = Math.min(MAX_DERIVATIVE_BYTES, yield* uploadCeiling(ctx, limits, undefined));
    const stored = yield* ctx.blobs.putContent(input.body, { maxBytes: ceiling });
    yield* registerBlob(ctx, limits, { ...stored, mimeType });
    return yield* ctx.writeLock.withPermit(
      ctx.db.tx(
        Effect.gen(function* () {
          const now = yield* nowSeconds;
          // The lease may have run out while the body came in.
          const job = yield* derivativeJob(ctx, input);
          const draftId = job.draft_id;
          const version = Number(job.version);
          const old = yield* ctx.db.get<{ readonly sha256: string }>(
            "SELECT sha256 FROM draft_derivatives WHERE draft_id = ? AND version = ? AND kind = ?",
            [draftId, version, input.kind],
          );
          yield* ctx.db.run(
            "INSERT INTO draft_derivatives (draft_id, version, kind, sha256, mime_type," +
              " size_bytes, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)" +
              " ON CONFLICT (draft_id, version, kind) DO UPDATE SET sha256 = excluded.sha256," +
              " mime_type = excluded.mime_type, size_bytes = excluded.size_bytes," +
              " width = excluded.width, height = excluded.height, created_at = excluded.created_at",
            [
              draftId,
              version,
              input.kind,
              stored.sha256,
              mimeType,
              stored.size,
              input.width ?? null,
              input.height ?? null,
              now,
            ],
          );
          yield* refreshRefCount(ctx.db, stored.sha256);
          if (old !== undefined && old.sha256 !== stored.sha256) {
            // A replaced blob keeps a lease, so a reader that already holds its link can finish.
            const grace =
              limits.blobGcGraceSeconds > 0
                ? Math.min(LEASE_SECONDS, limits.blobGcGraceSeconds)
                : LEASE_SECONDS;
            yield* refreshRefCount(ctx.db, old.sha256);
            yield* ctx.db.run(
              "UPDATE content_blobs SET leased_until = MAX(leased_until, ?) WHERE sha256 = ?",
              [now + grace, old.sha256],
            );
          }
          return {
            draftId,
            version,
            kind: input.kind,
            sha256: stored.sha256,
            mimeType,
            sizeBytes: stored.size,
          };
        }),
      ),
    );
  });

/** The blob of one derivative of a draft's latest version, for the reader route. */
export const derivativeOf = (
  ctx: DraftsCtx,
  draft: Doc,
  kind: DerivativeKind,
): Effect.Effect<
  { readonly sha256: string; readonly mimeType: string; readonly sizeBytes: number } | undefined,
  StorageError
> =>
  Effect.gen(function* () {
    const row = yield* ctx.db.get<{
      readonly sha256: string;
      readonly mime_type: string | null;
      readonly size_bytes: number | bigint;
    }>(
      "SELECT sha256, mime_type, size_bytes FROM draft_derivatives" +
        " WHERE draft_id = ? AND version = ? AND kind = ?",
      [String(draft["draftId"]), asInt(draft["latestVersionNumber"]) ?? 1, kind],
    );
    return row === undefined
      ? undefined
      : {
          sha256: row.sha256,
          mimeType: row.mime_type ?? defaultTypeOf(kind),
          sizeBytes: Number(row.size_bytes),
        };
  });

// --- Source -------------------------------------------------------------------------------------

export interface JobSource {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly filename: string;
}

/** The blob a running job reads: the file, or one file of a site. */
export const jobSource = (
  ctx: DraftsCtx,
  jobId: string,
  path: string | undefined,
): Effect.Effect<JobSource | undefined, StorageError> =>
  Effect.gen(function* () {
    const job = yield* ctx.db.get<JobRow>(`SELECT ${JOB_COLUMNS} FROM ingest_jobs WHERE id = ?`, [
      jobId,
    ]);
    if (job === undefined || job.status !== "running") {
      return undefined;
    }
    const row = yield* ctx.db.get<DraftTextRow>(
      `SELECT ${DRAFT_TEXT_COLUMNS} FROM drafts WHERE draft_id = ? AND deleted_at IS NULL`,
      [job.draft_id],
    );
    if (row === undefined) {
      return undefined;
    }
    const doc = yield* docOf(row.doc);
    if (row.kind === "site") {
      const rel = path ?? asString(doc["entry"]) ?? "index.html";
      const asset = yield* ctx.db.get<{
        readonly sha256: string;
        readonly size_bytes: number | bigint;
        readonly mime_type: string | null;
      }>(
        "SELECT sha256, size_bytes, mime_type FROM draft_assets" +
          " WHERE draft_id = ? AND version = ? AND rel_path = ?",
        [job.draft_id, Number(job.version), rel],
      );
      return asset === undefined
        ? undefined
        : {
            sha256: asset.sha256,
            sizeBytes: Number(asset.size_bytes),
            mimeType: asset.mime_type ?? "application/octet-stream",
            filename: rel,
          };
    }
    const sha256 = asString(doc["sha256"]);
    return sha256 === undefined
      ? undefined
      : {
          sha256,
          sizeBytes: asInt(doc["sizeBytes"]) ?? 0,
          mimeType: asString(doc["mimeType"]) ?? "application/octet-stream",
          filename: asString(doc["filename"]) ?? asString(doc["title"]) ?? "file",
        };
  });

// --- Status and reindex -------------------------------------------------------------------------

export interface IngestStatus {
  readonly counts: Readonly<Record<"pending" | "running" | "done" | "skipped" | "failed", number>>;
  readonly activeWorkers: number;
}

export const ingestStatus = (ctx: DraftsCtx): Effect.Effect<IngestStatus, StorageError> =>
  Effect.gen(function* () {
    const now = yield* nowSeconds;
    const rows = yield* ctx.db.all<{ readonly status: string; readonly n: number | bigint }>(
      "SELECT status, COUNT(*) AS n FROM ingest_jobs GROUP BY status",
    );
    const count = (status: string): number =>
      Number(rows.find((row) => row.status === status)?.n ?? 0);
    const workers = yield* ctx.db.get<{ readonly n: number | bigint }>(
      "SELECT COUNT(DISTINCT claimed_by) AS n FROM ingest_jobs WHERE status = 'running'" +
        " AND claimed_at >= ?",
      [now - LEASE_TTL_SECONDS],
    );
    return {
      counts: {
        pending: count("pending"),
        running: count("running"),
        done: count("done"),
        skipped: count("skipped"),
        failed: count("failed"),
      },
      activeWorkers: Number(workers?.n ?? 0),
    };
  });

export interface Reindexed {
  readonly draftId: string;
  readonly version: number;
  readonly pipelineTotal: number;
  readonly jobs: ReadonlyArray<{ readonly jobId: string; readonly step: string }>;
}

/** Replace the jobs of the latest version with a fresh set. A worker that holds one gets a 404. */
export const reindexDraft = (ctx: DraftsCtx, ref: string): Effect.Effect<Reindexed, StoreError> =>
  ctx.writeLock.withPermit(
    ctx.db.tx(
      Effect.gen(function* () {
        const draft = yield* resolveDraft(ctx.db, ref);
        if (draft === undefined || truthy(draft["deletedAt"])) {
          return yield* new NotFoundError({ message: "No such draft." });
        }
        const kind = asString(draft["kind"]) ?? "doc";
        if (kind === "doc") {
          return yield* invalid("A page draft has no ingest pipeline.");
        }
        const draftId = String(draft["draftId"]);
        const version = asInt(draft["latestVersionNumber"]) ?? 1;
        const now = yield* nowSeconds;
        yield* ctx.db.run("DELETE FROM ingest_jobs WHERE draft_id = ? AND version = ?", [
          draftId,
          version,
        ]);
        const steps = stepsFor({
          kind,
          mimeType: textOrNull(draft["mimeType"]),
          filename: textOrNull(draft["filename"]),
        });
        const ids = yield* enqueueJobs(ctx.db, draftId, version, steps, now);
        return {
          draftId,
          version,
          pipelineTotal: steps.length,
          jobs: steps.map((step, index) => ({ jobId: ids[index] ?? "", step })),
        };
      }),
    ),
  );
