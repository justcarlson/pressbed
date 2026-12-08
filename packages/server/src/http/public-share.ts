/**
 * The public-share service: internet links for drafts, through Cloudflare Pages. Node only.
 *
 * - One semaphore covers every ledger read-modify-write, so two jobs never race on the ledger.
 * - A job runs in the service scope, not in the request fiber: the request fiber is interrupted
 *   when its response closes, and a deployment must not stop half way. Each job runs
 *   uninterruptible, and the write fence admits it before the request answers: a freeze that
 *   starts after the answer waits for the job, and a job refused by the fence never starts.
 * - A deleted draft is remembered: a create job for it that has not deployed yet stops, and the
 *   revoke of the draft waits behind any create job still running for it.
 * - The job map keeps at most 64 jobs, each for 10 minutes after it ends.
 * - The one-time URL of an encrypted link (it holds the key) lives in the job only. The first
 *   poll that sees the job succeed takes it, and it is gone after that. It is never written to
 *   disk, to SQLite or to a log.
 */
import { randomBytes } from "node:crypto";
import { Cause, Deferred, Effect, Option, Predicate, Schema, Semaphore } from "effect";
import type { Layer } from "effect";
import type { Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import type { HttpClient } from "effect/http";
import { prepareSources } from "@pressbed/public-share/html-prep";
import type { PreparedDoc } from "@pressbed/public-share/html-prep";
import {
  incrementMonthlyDeploys,
  monthlyDeploysOf,
  readCounters,
  readLedger,
} from "@pressbed/public-share/ledger";
import {
  hostKeyOf,
  liveUrlOf,
  publishE2ee,
  publishPublic,
  revoke,
  revokeByDraft,
  sweep,
} from "@pressbed/public-share/ops";
import type { Ops } from "@pressbed/public-share/ops";
import type { PagesOptions } from "@pressbed/public-share/pages-client";
import { findAll, findingToken } from "@pressbed/public-share/scanner";
import { FINDING_RE, PrepError, PUBLIC_SLUG_RE, UsageError } from "@pressbed/public-share/schema";
import type { Ledger, LedgerEntry } from "@pressbed/public-share/schema";
import type { WriteFence } from "./context.ts";
import type {
  CreateOutcome,
  CreateRequest,
  JobKind,
  JobScope,
  JobStatus,
  JobView,
  PublicShareItem,
  PublicShareShape,
  RevokeOutcome,
  RevokeRequest,
  ScanFinding,
  SweepMetrics,
} from "./public-share-contract.ts";
import { MONTHLY_DEPLOY_BUDGET } from "./public-share-contract.ts";
import type { PublicShareSettings } from "./public-share-config.ts";

export const MAX_JOBS = 64;
export const JOB_TTL_MS = 10 * 60 * 1000;
const DAY_MS = 86_400_000;
const MAX_PASSPHRASE = 1024;

interface Job {
  readonly id: string;
  readonly kind: JobKind;
  status: JobStatus;
  readonly createdAt: number;
  finishedAt?: number;
  readonly draftId?: string | undefined;
  readonly accountId?: string | undefined;
  readonly admin: boolean;
  share?: PublicShareItem;
  /** The e2ee link with its key. Memory only; taken by the first succeeded poll. */
  oneTimeUrl?: string | undefined;
  code?: string;
  error?: string;
  metrics?: SweepMetrics;
}

/** A failed job: a stable code and a message that holds no secret. */
interface JobFailure {
  readonly code: string;
  readonly error: string;
}

const failure = (code: string, error: string): JobFailure => ({ code, error });

const isUsageError = Schema.is(UsageError);
const isPrepError = Schema.is(PrepError);

/** Map any failure of an operation to a job failure. Cloudflare text never reaches the browser. */
const toFailure = (failed: unknown): JobFailure => {
  if (isUsageError(failed)) return failure("invalid_request", failed.message);
  if (isPrepError(failed)) return failure("prepare_failed", failed.message);
  if (Predicate.isTagged(failed, "ScanBlockedError")) {
    return failure("scan_blocked", "The scanner blocked this publish.");
  }
  if (Predicate.isTagged(failed, "PagesError")) {
    return failure("deploy_failed", "Cloudflare Pages did not take the deployment. Try again.");
  }
  if (Predicate.isTagged(failed, "CryptoError")) {
    return failure("crypto_failed", "The document could not be sealed.");
  }
  return failure("ledger_failed", "The share ledger could not be updated.");
};

const newJobId = (): string => randomBytes(16).toString("base64url");

export const itemOf = (settings: PublicShareSettings, entry: LedgerEntry): PublicShareItem => {
  const hostKey = hostKeyOf(entry);
  return {
    shareId: entry.shareId,
    mode: entry.mode,
    hostKey,
    host: settings.config.hosts[hostKey],
    path: entry.canonicalPath,
    url: entry.mode === "public" ? liveUrlOf(settings.config, entry) : null,
    slug: entry.slug ?? null,
    status: entry.status,
    draftVersion: entry.draftVersion ?? null,
    publishedAt: entry.publishedAt,
    expiresAt: entry.expiresAt,
    revokedAt: entry.revokedAt ?? null,
    hasPassphrase: entry.hasPassphrase === true,
  };
};

const isLive = (entry: LedgerEntry): boolean =>
  entry.status === "active" || entry.status === "revoking";

/** True when a sweep at `now` deploys: something expires or ages out, or a tombstone is owed. */
const sweepDeploys = (ledger: Ledger, now: Date): boolean =>
  ledger.entries.some(
    (entry) =>
      (entry.status === "active" &&
        entry.expiresAt !== null &&
        Date.parse(entry.expiresAt) < now.getTime()) ||
      (entry.status === "tombstoned" &&
        entry.tombstoneUntil !== undefined &&
        Date.parse(entry.tombstoneUntil) < now.getTime()) ||
      (entry.status === "revoking" && entry.tombstoneDeployed !== true),
  );

/** True when revoking `entries` deploys: one is still active, or owes its tombstone. */
const revokeDeploys = (entries: ReadonlyArray<LedgerEntry>): boolean =>
  entries.some(
    (entry) =>
      entry.status === "active" ||
      (entry.status === "revoking" && entry.tombstoneDeployed !== true),
  );

/** Accepted TTLs: `none`, or 1 to 90 days. */
const TTL_RE = /^(?:none|[1-9]d|[1-8][0-9]d|90d)$/u;

export interface PublicShareOptions {
  readonly now?: () => Date;
  readonly pages?: PagesOptions;
  /** The HTTP client for Cloudflare. Tests pass a fake; the server uses `fetch`. */
  readonly http?: Layer.Layer<HttpClient.HttpClient>;
}

/** Build the service. Its jobs live in the current scope: closing it waits for them. */
export const makePublicShare = (
  settings: PublicShareSettings,
  writeFence: WriteFence,
  options: PublicShareOptions = {},
): Effect.Effect<PublicShareShape, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    const jobs = new Map<string, Job>();
    const now = options.now ?? (() => new Date());
    const httpLayer = options.http ?? FetchHttpClient.layer;
    const ops: Ops = {
      config: settings.config,
      stateDir: settings.stateDir,
      target: {
        accountId: settings.accountId,
        project: settings.project,
        token: settings.token,
        ...(settings.apiBase === undefined ? {} : { apiBase: settings.apiBase }),
      },
      now,
      ...(options.pages === undefined ? {} : { pages: options.pages }),
    };
    const topologyRules = new Set(
      settings.rules.filter((rule) => rule.kind === "topology").map((rule) => rule.id),
    );

    /** Drafts deleted while this server runs. A create job for one of them stops before it deploys. */
    const deletedDrafts = new Set<string>();

    const ledgerOrEmpty = readLedger(settings.stateDir).pipe(
      Effect.catch(() => Effect.succeed<Ledger>({ version: 1, entries: [] })),
    );

    const unfinished = (job: Job): boolean => job.status === "pending" || job.status === "running";

    /** True while a job that can add, change or revoke a share has not ended. */
    const shareJobRunning = (draftId?: string): boolean => {
      for (const job of jobs.values()) {
        if (job.kind === "sweep" || !unfinished(job)) continue;
        if (draftId === undefined || job.draftId === draftId) return true;
      }
      return false;
    };

    /** Drop finished jobs older than the TTL, then the oldest finished jobs over the cap. */
    const prune = (): boolean => {
      const cutoff = Date.now() - JOB_TTL_MS;
      for (const [id, job] of jobs) {
        if (job.finishedAt !== undefined && job.finishedAt < cutoff) jobs.delete(id);
      }
      for (const [id, job] of jobs) {
        if (jobs.size < MAX_JOBS) break;
        if (job.finishedAt !== undefined) jobs.delete(id);
      }
      return jobs.size < MAX_JOBS;
    };

    const busy = {
      _tag: "Refused",
      status: 429,
      code: "too_many_jobs",
      error: "Too many internet-link jobs are running. Try again in a minute.",
    } as const;

    const readOnlyRefusal = {
      _tag: "Refused",
      status: 503,
      code: "read_only",
      error: "Pressbed is read-only. Try again later.",
    } as const;

    type Started =
      | { readonly _tag: "Started"; readonly jobId: string }
      | typeof busy
      | typeof readOnlyRefusal;

    /**
     * Queue `work` as a job. The write fence admits the job before this returns, so a freeze that
     * starts later waits for it; a job the fence refuses never starts. The job then waits for the
     * ledger lock and runs to the end even when the request that started it is gone.
     *
     * `nested` admits the job while a freeze waits for the request that starts it (a draft
     * delete). `force` starts it over the job cap.
     */
    const start = (
      fields: Pick<Job, "kind" | "draftId" | "accountId" | "admin">,
      work: (job: Job) => Effect.Effect<void, JobFailure>,
      options: { readonly nested?: boolean; readonly force?: boolean } = {},
    ): Effect.Effect<Started> =>
      Effect.gen(function* () {
        if (!prune() && options.force !== true) return busy;
        const job: Job = { id: newJobId(), status: "pending", createdAt: Date.now(), ...fields };
        jobs.set(job.id, job);
        const admitted = yield* Deferred.make<boolean>();
        const admit = options.nested === true ? writeFence.admitNested : writeFence.admit;
        const run = admit(
          Deferred.succeed(admitted, true).pipe(
            Effect.andThen(
              lock.withPermit(
                Effect.suspend(() => {
                  job.status = "running";
                  return work(job);
                }),
              ),
            ),
          ),
        ).pipe(
          Effect.flatMap((result) =>
            Option.isSome(result)
              ? Effect.void
              : Deferred.succeed(admitted, false).pipe(
                  Effect.andThen(Effect.fail(failure(readOnlyRefusal.code, readOnlyRefusal.error))),
                ),
          ),
        );
        yield* run.pipe(
          Effect.matchCause({
            onSuccess: () => {
              job.status = "succeeded";
              job.finishedAt = Date.now();
            },
            onFailure: (cause) => {
              const fail = Option.getOrElse(Cause.findErrorOption(cause), () =>
                failure("internal", "The job stopped unexpectedly."),
              );
              job.status = "failed";
              job.code = fail.code;
              job.error = fail.error;
              job.oneTimeUrl = undefined;
              job.finishedAt = Date.now();
            },
          }),
          Effect.uninterruptible,
          Effect.forkIn(scope),
        );
        if (yield* Deferred.await(admitted)) return { _tag: "Started", jobId: job.id } as const;
        jobs.delete(job.id);
        return readOnlyRefusal;
      });

    // Suspended: each deploy counts against the month it runs in, not the month the server started.
    const countDeploy = Effect.suspend(() =>
      incrementMonthlyDeploys(settings.stateDir, now()).pipe(Effect.asVoid),
    );

    const budgetLeft = readCounters(settings.stateDir).pipe(
      Effect.map((counters) => monthlyDeploysOf(counters, now()) < MONTHLY_DEPLOY_BUDGET),
      Effect.catch(() => Effect.succeed(false)),
    );

    const budgetRefusal = {
      _tag: "Refused",
      status: 429,
      code: "deploy_budget_exceeded",
      error: "The monthly deployment budget is used up. Revoking still works.",
    } as const;

    const create = (request: CreateRequest): Effect.Effect<CreateOutcome> =>
      Effect.gen(function* () {
        const refuse = (status: number, code: string, error: string): CreateOutcome => ({
          _tag: "Refused",
          status,
          code,
          error,
        });
        if (!TTL_RE.test(request.ttl)) {
          return refuse(400, "invalid_request", "expiry must be none or 1d to 90d.");
        }
        if (request.mode === "public") {
          if (request.passphrase !== undefined) {
            return refuse(400, "invalid_request", "A public page has no passphrase.");
          }
          if (request.slug !== undefined && !PUBLIC_SLUG_RE.test(request.slug)) {
            return refuse(
              400,
              "invalid_request",
              "The slug must be lower case letters, digits and hyphens, at most 63 characters.",
            );
          }
        } else if (request.passphrase !== undefined && request.passphrase.length > MAX_PASSPHRASE) {
          return refuse(400, "invalid_request", "The passphrase is too long.");
        }
        for (const token of request.allowedFindings) {
          const rule = token.split(":", 1)[0] ?? "";
          if (!FINDING_RE.test(token) || !topologyRules.has(rule)) {
            return refuse(
              400,
              "invalid_finding_token",
              "allowedFindings must be <rule>:<hash8> tokens of topology rules.",
            );
          }
        }
        if (request.mode === "public" && request.allowedFindings.length > 0) {
          return refuse(400, "invalid_request", "A public page takes no acknowledged findings.");
        }

        // The pre-scan runs here, before the 202, on the same text that the job publishes.
        const prepared = yield* prepareSources(request.pages, {
          titleOverride: request.title,
        }).pipe(
          Effect.map((doc): PreparedDoc | string => doc),
          Effect.catchTag("PrepError", (error) => Effect.succeed(error.message)),
        );
        if (typeof prepared === "string") {
          return refuse(422, "prepare_failed", prepared);
        }
        const allowed = new Set(request.mode === "e2ee" ? request.allowedFindings : []);
        const blocked: Array<ScanFinding> = findAll(prepared.pages, settings.rules)
          .filter(
            (finding) =>
              request.mode === "public" ||
              finding.kind === "credential" ||
              !allowed.has(findingToken(finding)),
          )
          .map((finding) => ({ ...finding, token: findingToken(finding) }));
        if (blocked.length > 0) {
          return { _tag: "Blocked", findings: blocked } as const;
        }
        if (!(yield* budgetLeft)) return budgetRefusal;

        return yield* start(
          {
            kind: "create",
            draftId: request.draftId,
            accountId: request.accountId,
            admin: false,
          },
          (job) =>
            Effect.gen(function* () {
              // Checked under the ledger lock: a draft deleted after the 202 never goes online.
              if (deletedDrafts.has(request.draftId)) {
                return yield* Effect.fail(failure("draft_deleted", "Draft was deleted."));
              }
              if (!(yield* budgetLeft)) {
                return yield* Effect.fail(failure(budgetRefusal.code, budgetRefusal.error));
              }
              yield* countDeploy;
              const fields = {
                doc: prepared,
                hostKey: request.hostKey,
                ttl: request.ttl,
                signer: settings.signer,
                rules: settings.rules,
                draftId: request.draftId,
                draftVersion: request.draftVersion,
                createdByAccountId: request.accountId,
              };
              const shareId =
                request.mode === "e2ee"
                  ? yield* publishE2ee(ops, {
                      ...fields,
                      passphrase:
                        request.passphrase === undefined || request.passphrase === ""
                          ? undefined
                          : request.passphrase,
                      allowedFindings: request.allowedFindings,
                    }).pipe(
                      Effect.map((result) => {
                        job.oneTimeUrl = `${result.url}#k=${result.key}`;
                        return result.shareId;
                      }),
                    )
                  : yield* publishPublic(ops, {
                      ...fields,
                      slug: request.slug,
                      replace: request.replace,
                      expectedDraftId: request.draftId,
                    }).pipe(Effect.map((result) => result.shareId));
              const ledger = yield* readLedger(settings.stateDir);
              const entry = ledger.entries.find((item) => item.shareId === shareId);
              if (entry !== undefined) {
                job.share = itemOf(settings, entry);
                yield* request.onCreated(job.share);
              }
            }).pipe(
              Effect.provide(httpLayer),
              Effect.mapError((error) =>
                "code" in error && "error" in error && typeof error.code === "string"
                  ? (error as JobFailure)
                  : toFailure(error),
              ),
            ),
        );
      });

    const revokeShare = (request: RevokeRequest): Effect.Effect<RevokeOutcome> =>
      Effect.gen(function* () {
        const ledger = yield* ledgerOrEmpty;
        const entry = ledger.entries.find(
          (item) => item.shareId === request.shareId && item.draftId === request.draftId,
        );
        if (entry === undefined || !isLive(entry)) {
          return {
            _tag: "Refused",
            status: 404,
            code: "not_found",
            error: "That internet link was not found.",
          } as const;
        }
        return yield* start(
          {
            kind: "revoke",
            draftId: request.draftId,
            accountId: request.accountId,
            admin: false,
          },
          (job) =>
            Effect.gen(function* () {
              const current = (yield* readLedger(settings.stateDir)).entries.filter(
                (item) => item.shareId === request.shareId,
              );
              if (revokeDeploys(current)) yield* countDeploy;
              yield* revoke(ops, request.shareId);
              const after = (yield* readLedger(settings.stateDir)).entries.find(
                (item) => item.shareId === request.shareId,
              );
              if (after !== undefined) {
                job.share = itemOf(settings, after);
                if (entry.status === "active") yield* request.onRevoked(job.share);
              }
            }).pipe(Effect.provide(httpLayer), Effect.mapError(toFailure)),
        );
      });

    /**
     * Called from inside the admitted draft delete. The draft is marked deleted first, so a create
     * job that has not deployed stops. A revoke job is queued when the ledger has a live share of
     * the draft, or when a create job for it has not ended (it may deploy before it sees the
     * mark). The job is admitted before this returns, so a freeze cannot cut in between, and runs
     * over the job cap. A failed revoke leaves the shares `revoking`; the next sweep finishes them.
     */
    const revokeForDraft = (draftId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        deletedDrafts.add(draftId);
        // Jobs first, then the ledger: a create job writes the ledger before it ends.
        if (!shareJobRunning(draftId)) {
          const live = yield* readLedger(settings.stateDir).pipe(
            Effect.map((ledger) =>
              ledger.entries.some((entry) => entry.draftId === draftId && isLive(entry)),
            ),
            Effect.catch(() => Effect.succeed(true)),
          );
          if (!live) return;
        }
        yield* start(
          { kind: "revoke-draft", draftId, admin: true },
          () =>
            Effect.gen(function* () {
              const current = (yield* readLedger(settings.stateDir)).entries.filter(
                (entry) => entry.draftId === draftId,
              );
              if (revokeDeploys(current)) yield* countDeploy;
              yield* revokeByDraft(ops, draftId);
            }).pipe(
              Effect.provide(httpLayer),
              Effect.mapError(() =>
                failure(
                  "revoke_pending",
                  "The links are revoking. The next sweep finishes the job.",
                ),
              ),
            ),
          { nested: true, force: true },
        );
      });

    const sweepJob: Effect.Effect<RevokeOutcome> = Effect.gen(function* () {
      return yield* start({ kind: "sweep", admin: true }, (job) =>
        Effect.gen(function* () {
          if (sweepDeploys(yield* readLedger(settings.stateDir), now())) yield* countDeploy;
          const result = yield* sweep(ops);
          job.metrics = {
            expired: result.expired,
            dropped: result.dropped,
            pending: result.pending,
            active: result.active,
            tombstones: result.tombstones,
            expiredSweptTotal: result.expiredSweptTotal,
          };
        }).pipe(Effect.provide(httpLayer), Effect.mapError(toFailure)),
      );
    });

    const jobView = (jobId: string, scopeOf: JobScope): Effect.Effect<JobView | undefined> =>
      Effect.sync(() => {
        prune();
        const job = jobs.get(jobId);
        if (job === undefined) return undefined;
        const allowed =
          scopeOf.admin === true
            ? job.admin && job.kind === "sweep"
            : !job.admin &&
              job.draftId === scopeOf.draftId &&
              job.accountId !== undefined &&
              job.accountId === scopeOf.accountId;
        if (!allowed) return undefined;
        const oneTimeUrl = job.status === "succeeded" ? job.oneTimeUrl : undefined;
        if (oneTimeUrl !== undefined) job.oneTimeUrl = undefined;
        return {
          jobId: job.id,
          kind: job.kind,
          status: job.status,
          ...(job.share === undefined ? {} : { share: job.share }),
          ...(oneTimeUrl === undefined ? {} : { oneTimeUrl }),
          ...(job.code === undefined ? {} : { code: job.code }),
          ...(job.error === undefined ? {} : { error: job.error }),
          ...(job.metrics === undefined ? {} : { metrics: job.metrics }),
        };
      });

    return {
      hosts: settings.config.hosts,
      listForDraft: (draftId) =>
        Effect.map(ledgerOrEmpty, (ledger) =>
          ledger.entries
            .filter((entry) => entry.draftId === draftId && isLive(entry))
            .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
            .map((entry) => itemOf(settings, entry)),
        ),
      // Fails closed: a share job that has not ended, or a ledger that cannot be read, counts as
      // live. The ledger is read under the lock, so no job changes it half way through the read.
      hasLiveShares: Effect.suspend(() =>
        shareJobRunning()
          ? Effect.succeed(true)
          : lock.withPermit(
              Effect.suspend(() =>
                shareJobRunning()
                  ? Effect.succeed(true)
                  : readLedger(settings.stateDir).pipe(
                      Effect.map((ledger) => ledger.entries.some(isLive)),
                      Effect.catch(() => Effect.succeed(true)),
                    ),
              ),
            ),
      ),
      create,
      revoke: revokeShare,
      revokeForDraft,
      sweep: sweepJob,
      job: jobView,
    } satisfies PublicShareShape;
  });

/** Days until `expiresAt`, rounded up, for a label. */
export const daysLeft = (expiresAt: string | null, now: Date): number | null =>
  expiresAt === null
    ? null
    : Math.max(0, Math.ceil((Date.parse(expiresAt) - now.getTime()) / DAY_MS));
