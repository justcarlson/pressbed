/**
 * The operations: publish (Mode 1 and Mode 2), revoke, sweep and the capsule export.
 *
 * Order matters here, and it is the same every time:
 *   1. change the ledger and the state folder, and write them to disk
 *   2. rebuild the whole site and deploy it
 *   3. only then clean up old deployments and check the live host
 * A crash between two steps leaves a ledger that the next `sweep-expired` finishes.
 *
 * A revoked share goes `active` -> `revoking` -> `tombstoned` -> `dropped`:
 *   - `revoking`: the site carries inert bytes on every path of the share, but an old deployment
 *     that still holds the content may exist. Each is deleted, and the live host is checked.
 *   - `tombstoned`: the old deployments are gone and the live host serves the inert bytes. The
 *     inert bytes stay for 8 days, because Pages can serve a dropped asset for about a week.
 *   - `dropped`: the paths leave the site. Nothing of the share is left.
 * A warm preview cache never causes a loop: a failed live check is retried at the next sweep and
 * needs no new deployment.
 */
import { Cause, Effect, Exit, Option, Predicate, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { injectDocumentChromeAndToc } from "@pressbed/core/html-rewriters";
import { validateHtmlDetailed } from "@pressbed/core/html-validator";
import { configPath } from "./config.ts";
import type { LoadedConfig } from "./config.ts";
import { encryptEnvelope, generateDocKey, generateShareId } from "./crypto.ts";
import type { Signer } from "./crypto.ts";
import { buildShellHtml } from "./decryptor-shell.ts";
import { neutralizeLinks } from "./html-prep.ts";
import type { PreparedDoc } from "./html-prep.ts";
import {
  DEFAULT_PROM_PREFIX,
  readBundlesFor,
  readCounters,
  readPublicBundle,
  readEnvelopesFor,
  readLedger,
  removeEnvelope,
  removePublicBundle,
  siteDir,
  upsertEntry,
  writeCounters,
  writeEnvelope,
  writeLedger,
  writeMetricsFile,
  writePublicBundle,
} from "./ledger.ts";
import {
  deleteDeployment,
  deploy,
  ensureProject,
  listDeployments,
  tombstoneServed,
} from "./pages-client.ts";
import type { PagesOptions, PagesTarget } from "./pages-client.ts";
import { buildPublicBundle } from "./public-bundle.ts";
import { buildSandboxSite, SANDBOX_RUNNER_ROUTE } from "./sandbox-runner.ts";
import { DEFAULT_RULES, loadScannerRules, scanPages } from "./scanner.ts";
import type { ScanRule } from "./scanner.ts";
import {
  PUBLIC_SLUG_RE,
  PagesError,
  UsageError,
  allowedParentOrigins,
  ttlSeconds,
} from "./schema.ts";
import type {
  HostKey,
  Ledger,
  LedgerEntry,
  LedgerError,
  PublicConfig,
  ScanBlockedError,
} from "./schema.ts";
import { REVOKED_HTML, e2eePagePath, planSite, writeSite } from "./site-builder.ts";

const DAY_MS = 86_400_000;
export const TOMBSTONE_DAYS = 8;
const MAX_TRACKED_DEPLOYMENTS = 200;

export interface Ops {
  readonly config: PublicConfig;
  readonly stateDir: string;
  readonly target: PagesTarget;
  readonly now: () => Date;
  readonly pages?: PagesOptions | undefined;
}

type OpsError = LedgerError | PagesError;
type Run<A, E = OpsError> = Effect.Effect<A, E, HttpClient.HttpClient>;

const usage = (message: string) => new UsageError({ message });

// --- Shared helpers ----------------------------------------------------------------------------

/** The default rules plus the extra rules file named in the config. A bad file fails closed. */
export const loadRules = (
  loaded: LoadedConfig,
): Effect.Effect<ReadonlyArray<ScanRule>, ScanBlockedError> =>
  loadScannerRules(
    loaded.config.scannerRulesPath === undefined
      ? undefined
      : configPath(loaded, loaded.config.scannerRulesPath),
  ).pipe(Effect.map((extra) => [...DEFAULT_RULES, ...extra]));

export const expiryOf = (ttl: string, now: Date): Effect.Effect<string | null, UsageError> => {
  const seconds = ttlSeconds(ttl);
  if (seconds === undefined)
    return Effect.fail(usage("The TTL must be 'none' or 1d to 90d, such as 14d."));
  return Effect.succeed(
    seconds === null ? null : new Date(now.getTime() + seconds * 1000).toISOString(),
  );
};

export const slugify = (title: string): string => {
  const base = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40)
    .replace(/-+$/gu, "");
  return base === "" ? "doc" : base;
};

const randomSuffix = (): string =>
  generateShareId()
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "x")
    .slice(0, 5);

const addId = (ids: ReadonlyArray<string>, id: string | undefined): ReadonlyArray<string> =>
  [...new Set([...ids, id])].filter(Predicate.isNotUndefined).slice(-MAX_TRACKED_DEPLOYMENTS);

/** Add the deployment to every active entry: each share that is live now is in it. */
const trackDeployment = (ledger: Ledger, deploymentId: string | undefined): Ledger => ({
  ...ledger,
  entries: ledger.entries.map((entry) =>
    entry.status === "active"
      ? { ...entry, deploymentIds: addId(entry.deploymentIds, deploymentId) }
      : entry,
  ),
});

/** Rebuild the whole site from state, write it to the site folder and deploy it. */
const deployAll = (ops: Ops, ledger: Ledger): Run<string> =>
  Effect.gen(function* () {
    const envelopes = yield* readEnvelopesFor(ops.stateDir, ledger);
    const publicBundles = yield* readBundlesFor(ops.stateDir, ledger);
    const files = yield* planSite({ config: ops.config, ledger, envelopes, publicBundles });
    yield* writeSite(siteDir(ops.stateDir), files);
    const deployment = yield* deploy(ops.target, files, ops.pages);
    return deployment.id;
  });

/** True when the error was raised at or after `POST /deployments`: the deployment may be live. */
const isPagesError = Schema.is(PagesError);
const wasAttempted = (error: unknown): error is PagesError =>
  isPagesError(error) && error.deploymentAttempted === true;

const DEFAULT_HOST_KEY = { e2ee: "s", public: "share" } as const;

/** The host key of a share: its own, else `s` for Mode 1 and `share` for Mode 2. */
export const hostKeyOf = (entry: Pick<LedgerEntry, "mode" | "hostKey">): HostKey =>
  entry.hostKey ?? DEFAULT_HOST_KEY[entry.mode];

/** True for the share that holds a public slug. A dropped share frees its slug. */
const holdsSlug = (slug: string) => (entry: LedgerEntry) =>
  entry.mode === "public" && entry.slug === slug && entry.status !== "dropped";

export const liveUrlOf = (config: PublicConfig, entry: LedgerEntry): string =>
  `https://${config.hosts[hostKeyOf(entry)]}/${entry.canonicalPath}`;

/**
 * The rollback of a publish, run on every exit of its deployment step. A typed error raised
 * before `POST /deployments` went out runs `undo`. Any other end runs `keep`: a deployment error
 * after the upload started, an interruption or a defect may leave the deployment live.
 */
const rollbackOnExit =
  (keep: (deploymentId: string | undefined) => Effect.Effect<void>, undo: Effect.Effect<void>) =>
  <A, E>(exit: Exit.Exit<A, E>): Effect.Effect<void> => {
    if (Exit.isSuccess(exit)) return Effect.void;
    const error = Cause.findErrorOption(exit.cause);
    if (Option.isSome(error) && !Cause.hasInterrupts(exit.cause)) {
      return wasAttempted(error.value) ? keep(error.value.deploymentId) : undo;
    }
    return keep(undefined);
  };

/**
 * Write the ledger with the new `entry`, deploy it and track the deployment. A failure runs
 * `cleanup`, then puts the ledger back. Once `POST /deployments` went out, the deployment may be
 * live, so the share stays in the ledger: a new share as `revoking`, so that `revoke` and `sweep`
 * tombstone its paths and prune the deployment; a replace as the `previous` version with every
 * path of both versions. An interruption after the upload began is treated the same way.
 */
const commitPublish = (
  ops: Ops,
  ledger: Ledger,
  entry: LedgerEntry,
  cleanup: Effect.Effect<void, LedgerError>,
  previous?: LedgerEntry,
): Run<void> =>
  Effect.gen(function* () {
    const next = upsertEntry(ledger, entry);
    yield* writeLedger(ops.stateDir, next);
    const restore = (to: Ledger) =>
      cleanup.pipe(
        Effect.flatMap(() => writeLedger(ops.stateDir, to)),
        Effect.ignore,
      );
    const keep = (id: string | undefined) =>
      restore(
        previous === undefined
          ? upsertEntry(
              trackDeployment(next, id),
              beginRevoke({ ...entry, deploymentIds: addId(entry.deploymentIds, id) }, ops.now()),
            )
          : upsertEntry(trackDeployment(ledger, id), {
              ...previous,
              manifestPaths: entry.manifestPaths,
              deploymentIds: addId(previous.deploymentIds, id),
            }),
      );
    const deploymentId = yield* deployAll(ops, next).pipe(
      Effect.onExit(rollbackOnExit(keep, restore(ledger))),
    );
    yield* writeLedger(ops.stateDir, trackDeployment(next, deploymentId));
  });

/** The optional server fields of a new ledger entry. */
interface DraftFields {
  readonly draftId?: string | undefined;
  readonly draftVersion?: number | undefined;
  readonly createdByAccountId?: string | undefined;
}

const draftFieldsOf = (input: DraftFields) => ({
  ...(input.draftId === undefined ? {} : { draftId: input.draftId }),
  ...(input.draftVersion === undefined ? {} : { draftVersion: input.draftVersion }),
  ...(input.createdByAccountId === undefined
    ? {}
    : { createdByAccountId: input.createdByAccountId }),
});

// --- Publish: Mode 1 ---------------------------------------------------------------------------

export interface PublishE2eeInput extends DraftFields {
  readonly doc: PreparedDoc;
  /** The host that serves the share. Default `s`. */
  readonly hostKey?: HostKey | undefined;
  readonly ttl: string;
  readonly passphrase?: string | undefined;
  readonly allowedFindings?: ReadonlyArray<string> | undefined;
  readonly signer: Signer;
  readonly rules: ReadonlyArray<ScanRule>;
}

/** Seal a document into an envelope. No network and no state change. */
export const sealDocument = (input: PublishE2eeInput, now: Date) =>
  Effect.gen(function* () {
    const expiresAt = yield* expiryOf(input.ttl, now);
    const report = yield* scanPages(input.doc.pages, {
      mode: "e2ee",
      allowedFindings: input.allowedFindings,
      rules: input.rules,
    });
    const pagesWithToc: Record<string, string> = {};
    for (const [path, html] of Object.entries(input.doc.pages)) {
      const hasScripts = validateHtmlDetailed(html).hasScripts;
      pagesWithToc[path] = injectDocumentChromeAndToc(html, {
        toc: true,
        includeScript: hasScripts,
      }).html;
    }
    const neutral = neutralizeLinks({ ...input.doc, pages: pagesWithToc });
    const shareId = generateShareId();
    const key = generateDocKey();
    const envelope = yield* encryptEnvelope({
      archive: {
        format: "pb-archive-v1",
        entry: neutral.entry,
        pages: neutral.pages,
        externalLinks: neutral.externalLinks,
      },
      shareId,
      docKey: key,
      passphrase: input.passphrase,
      pad: true,
      expiresAt,
      publishedAt: now.toISOString(),
      signer: input.signer,
    });
    return { envelope, shareId, key, expiresAt, allowed: report.allowed.length };
  });

export const publishE2ee = (ops: Ops, input: PublishE2eeInput) =>
  Effect.gen(function* () {
    const now = ops.now();
    const sealed = yield* sealDocument(input, now);
    const ledger = yield* readLedger(ops.stateDir);
    const hostKey =
      input.hostKey ?? (ops.config.hosts.s === ops.config.hosts.share ? "share" : "s");
    const entry: LedgerEntry = {
      shareId: sealed.shareId,
      mode: "e2ee",
      canonicalPath: `s/${sealed.shareId}`,
      manifestPaths: [e2eePagePath(sealed.shareId)],
      status: "active",
      version: 1,
      publishedAt: now.toISOString(),
      expiresAt: sealed.expiresAt,
      deploymentIds: [],
      manifestSha256: sealed.envelope.manifest.payloadSha256,
      kid: input.signer.kid,
      ...(input.allowedFindings === undefined || input.allowedFindings.length === 0
        ? {}
        : { allowedFindings: input.allowedFindings }),
      ...draftFieldsOf(input),
      hostKey,
      hasPassphrase: Boolean(input.passphrase),
    };
    yield* writeEnvelope(ops.stateDir, sealed.envelope);
    yield* commitPublish(ops, ledger, entry, removeEnvelope(ops.stateDir, sealed.shareId));
    return {
      shareId: sealed.shareId,
      // The URL without the key. The caller adds `#k=<key>`.
      url: `https://${ops.config.hosts[hostKey]}/s/${sealed.shareId}`,
      key: sealed.key,
      expiresAt: sealed.expiresAt,
      allowed: sealed.allowed,
      hostKey,
    };
  });

// --- Publish: Mode 2 ---------------------------------------------------------------------------

export interface PublishPublicInput extends DraftFields {
  readonly doc: PreparedDoc;
  /** The host that serves the share. Default `share`. */
  readonly hostKey?: HostKey | undefined;
  /**
   * With `replace`, the draft that must own the active slug. A slug of another draft, or of a CLI
   * share, is refused.
   */
  readonly expectedDraftId?: string | undefined;
  readonly ttl: string;
  readonly slug?: string | undefined;
  readonly replace: boolean;
  readonly signer: Signer;
  readonly rules: ReadonlyArray<ScanRule>;
}

export const publishPublic = (ops: Ops, input: PublishPublicInput) =>
  Effect.gen(function* () {
    const now = ops.now();
    const expiresAt = yield* expiryOf(input.ttl, now);
    // A slug from the title always passes the check.
    let slug = input.slug ?? slugify(input.doc.title);
    if (!PUBLIC_SLUG_RE.test(slug)) {
      return yield* usage(
        "The slug must be lower case letters, digits and hyphens, at most 63 characters.",
      );
    }
    // Mode 2 has no encryption. Every finding blocks and no override applies.
    yield* scanPages(input.doc.pages, { mode: "public", rules: input.rules });
    const ledger = yield* readLedger(ops.stateDir);
    const existing = ledger.entries.find(holdsSlug(slug));
    const replacing = input.replace && existing?.status === "active";
    if (replacing && existing.draftId !== (input.expectedDraftId ?? existing.draftId)) {
      return yield* usage(`The slug ${slug} belongs to another document.`);
    }
    if (existing !== undefined) {
      if (input.slug === undefined) slug = `${slug.slice(0, 50)}-${randomSuffix()}`;
      else if (!replacing) {
        return yield* usage(
          existing.status === "active"
            ? `The slug ${slug} is in use. Add --replace to publish a new version.`
            : `The slug ${slug} belongs to a revoked share and is not free yet.`,
        );
      }
    }
    const previous = ledger.entries.find(holdsSlug(slug));
    const { shareId, manifestPaths, version, deploymentIds } = previous ?? {
      shareId: generateShareId(),
      manifestPaths: [],
      version: 0,
      deploymentIds: [],
    };
    const hostKey = input.hostKey ?? "share";
    const bundle = yield* buildPublicBundle({
      doc: input.doc,
      slug,
      shareId,
      host: ops.config.hosts[hostKey],
      publishedAt: now.toISOString(),
      expiresAt,
      signer: input.signer,
      config: ops.config,
    });
    const entry: LedgerEntry = {
      shareId,
      mode: "public",
      slug,
      canonicalPath: `p/${slug}/`,
      // Keep every path an earlier version owned, so a later revoke covers them all.
      manifestPaths: [...new Set([...manifestPaths, ...bundle.sitePaths])].sort(),
      status: "active",
      version: version + 1,
      publishedAt: now.toISOString(),
      expiresAt,
      deploymentIds,
      manifestSha256: bundle.manifestSha256,
      kid: input.signer.kid,
      ...draftFieldsOf(input),
      hostKey,
    };
    // A replace overwrites the folder of the live version. Keep its files, so a failed deployment
    // puts them back and the next deployment still carries the version that is live.
    const restoreFiles =
      previous === undefined
        ? removePublicBundle(ops.stateDir, slug)
        : Effect.forEach(
            Option.toArray(Option.fromNullishOr(yield* readPublicBundle(ops.stateDir, slug))),
            (prior) => writePublicBundle(ops.stateDir, slug, prior),
          );
    yield* writePublicBundle(ops.stateDir, slug, bundle.files);
    yield* commitPublish(ops, ledger, entry, restoreFiles.pipe(Effect.ignore), previous);
    return { shareId, slug, url: bundle.url, expiresAt, hostKey, version: entry.version };
  });

// --- Revoke and sweep --------------------------------------------------------------------------

const beginRevoke = (entry: LedgerEntry, now: Date): LedgerEntry => ({
  ...entry,
  status: "revoking",
  revokedAt: now.toISOString(),
  tombstoneUntil: new Date(now.getTime() + TOMBSTONE_DAYS * DAY_MS).toISOString(),
});

/** Remove the secret material of a share from the state folder. */
const forget = (stateDir: string, entry: LedgerEntry): Effect.Effect<void, LedgerError> =>
  entry.mode === "e2ee"
    ? removeEnvelope(stateDir, entry.shareId)
    : entry.slug === undefined
      ? Effect.void
      : removePublicBundle(stateDir, entry.slug);

/**
 * Finish every `revoking` share: delete the deployments that held it, then check that the live
 * host serves the inert bytes. A share that passes both becomes `tombstoned`. One that does not
 * stays `revoking` and is tried again at the next sweep. It never triggers a new deployment.
 */
const reconcile = (ops: Ops, ledger: Ledger): Run<{ ledger: Ledger; pending: number }> =>
  Effect.gen(function* () {
    // A deployment that failed while it was polled sits in no entry. Any older deployment may hold
    // the revoked share, so every deployment but the live one goes, tracked or not. A failed
    // listing leaves the share `revoking` for the next sweep.
    const untracked = yield* Effect.cached(
      listDeployments(ops.target).pipe(
        Effect.map((listing) => listing.ids.filter((id) => id !== listing.productionId)),
      ),
    );
    const remove = (id: string) =>
      deleteDeployment(ops.target, id).pipe(Effect.orElseSucceed(() => "failed" as const));
    const finish = (entry: LedgerEntry) =>
      Effect.gen(function* () {
        const tracked = yield* Effect.forEach(entry.deploymentIds, remove);
        const others = yield* untracked;
        const rest = yield* Effect.forEach(
          others.filter((id) => !entry.deploymentIds.includes(id)),
          remove,
        );
        // The live deployment carries the inert bytes, so refusing to delete it is fine for `rest`.
        const clean =
          !tracked.includes("active-production") && ![...tracked, ...rest].includes("failed");
        return clean && (yield* tombstoneServed(liveUrlOf(ops.config, entry), REVOKED_HTML));
      }).pipe(Effect.orElseSucceed(() => false));
    let current = ledger;
    let pending = 0;
    for (const entry of ledger.entries.filter((item) => item.status === "revoking")) {
      // On a failure nothing changes. A deleted id is "already-gone" on the next try.
      if (entry.tombstoneDeployed === true && (yield* finish(entry)))
        current = upsertEntry(current, { ...entry, status: "tombstoned", deploymentIds: [] });
      else pending += 1;
    }
    return { ledger: current, pending };
  });

/**
 * Put the ledger and the live site in step. A deployment goes out when a share just began to
 * revoke (`force`) or when an earlier deployment never carried the inert bytes. Then every
 * revoking share is reconciled. The ledger is written last, so a crash repeats the same work.
 */
const settle = (
  ops: Ops,
  ledger: Ledger,
  force: boolean,
): Run<{ ledger: Ledger; pending: number }> =>
  Effect.gen(function* () {
    let current = ledger;
    if (
      force ||
      ledger.entries.some(
        (entry) => entry.status === "revoking" && entry.tombstoneDeployed !== true,
      )
    ) {
      const deploymentId = yield* deployAll(ops, ledger);
      // Every share that is live now is also in this deployment, so a later revoke must delete it.
      current = trackDeployment(
        {
          ...ledger,
          entries: ledger.entries.map((entry) =>
            entry.status === "revoking" ? { ...entry, tombstoneDeployed: true } : entry,
          ),
        },
        deploymentId,
      );
      yield* writeLedger(ops.stateDir, current);
    }
    const done = yield* reconcile(ops, current);
    if (done.ledger !== current) yield* writeLedger(ops.stateDir, done.ledger);
    return done;
  });

export interface RevokeResult {
  readonly shareId: string;
  readonly status: LedgerEntry["status"];
}

/** The status of a share in the ledger. One that left the ledger is still `revoking`. */
const statusIn = (ledger: Ledger, entry: LedgerEntry): RevokeResult => ({
  shareId: entry.shareId,
  status: ledger.entries.find((item) => item.shareId === entry.shareId)?.status ?? "revoking",
});

/**
 * Revoke shares. Each active one goes to `revoking` and loses its secret material first; then one
 * deployment carries all the inert bytes. Shares already past `revoking` are left as they are.
 */
const revokeEntries = (ops: Ops, ledger: Ledger, owned: ReadonlyArray<LedgerEntry>): Run<Ledger> =>
  Effect.gen(function* () {
    if (!owned.some((entry) => ["active", "revoking"].includes(entry.status))) return ledger;
    const now = ops.now();
    const starting = owned.filter((entry) => entry.status === "active");
    const revoking = starting.reduce(
      (current, entry) => upsertEntry(current, beginRevoke(entry, now)),
      ledger,
    );
    yield* writeLedger(ops.stateDir, revoking);
    yield* Effect.forEach(starting, (entry) => forget(ops.stateDir, entry));
    return (yield* settle(ops, revoking, starting.length > 0)).ledger;
  });

export const revoke = (ops: Ops, ref: string): Run<RevokeResult, OpsError | UsageError> =>
  Effect.gen(function* () {
    const ledger = yield* readLedger(ops.stateDir);
    const entry = ledger.entries.find((item) => item.shareId === ref || holdsSlug(ref)(item));
    if (entry === undefined) return yield* usage("No share matches that id or slug.");
    return statusIn(yield* revokeEntries(ops, ledger, [entry]), entry);
  });

/** Revoke every active share of one draft, such as when the draft is deleted. */
export const revokeByDraft = (ops: Ops, draftId: string) =>
  Effect.gen(function* () {
    const ledger = yield* readLedger(ops.stateDir);
    const owned = ledger.entries.filter((entry) => entry.draftId === draftId);
    const done = yield* revokeEntries(ops, ledger, owned);
    return { shares: owned.map((entry) => statusIn(done, entry)) };
  });

/**
 * Expire what is due, drop tombstones that have aged out, deploy once if the site changed and
 * finish pending revocations. The metrics file is written whether the sweep passes or fails.
 */
export const sweep = (ops: Ops, promFile?: string, promPrefix = DEFAULT_PROM_PREFIX) => {
  const body = Effect.gen(function* () {
    const now = ops.now();
    const past = (iso: string | null | undefined) => Date.parse(iso ?? "") < now.getTime();
    const before = yield* readLedger(ops.stateDir);
    const due = before.entries.filter(
      (entry) => entry.status === "active" && past(entry.expiresAt),
    );
    const aged = before.entries.filter(
      (entry) => entry.status === "tombstoned" && past(entry.tombstoneUntil),
    );
    const ledger = [
      ...due.map((entry) => beginRevoke(entry, now)),
      ...aged.map((entry) => ({ ...entry, status: "dropped" as const })),
    ].reduce(upsertEntry, before);
    const changed = due.length + aged.length > 0;
    if (changed) {
      yield* writeLedger(ops.stateDir, ledger);
      yield* Effect.forEach(due, (entry) => forget(ops.stateDir, entry));
      // Count at the durable transition, so a failed deployment never loses or repeats a count.
      if (due.length > 0) {
        const counters = yield* readCounters(ops.stateDir);
        yield* writeCounters(ops.stateDir, {
          ...counters,
          expiredSweptTotal: counters.expiredSweptTotal + due.length,
        });
      }
    }
    const done = yield* settle(ops, ledger, changed);
    const { expiredSweptTotal } = yield* readCounters(ops.stateDir);
    const count = (...statuses: ReadonlyArray<LedgerEntry["status"]>) =>
      done.ledger.entries.filter((entry) => statuses.includes(entry.status)).length;
    return {
      expired: due.length,
      dropped: aged.length,
      pending: done.pending,
      active: count("active"),
      // Shares whose paths still carry inert bytes.
      tombstones: count("revoking", "tombstoned"),
      expiredSweptTotal,
      ledger: done.ledger,
    };
  });

  const metrics = (success: boolean, ledger: Ledger) =>
    promFile === undefined
      ? Effect.void
      : readCounters(ops.stateDir).pipe(
          Effect.flatMap((counters) =>
            writeMetricsFile(promFile, {
              success,
              timestampSeconds: ops.now().getTime() / 1000,
              ledger,
              expiredSweptTotal: counters.expiredSweptTotal,
              prefix: promPrefix,
            }),
          ),
          Effect.ignore,
        );

  // The metrics are written on every exit, an interruption included.
  return body.pipe(
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? metrics(true, exit.value.ledger)
        : readLedger(ops.stateDir).pipe(
            Effect.orElseSucceed((): Ledger => ({ version: 1, entries: [] })),
            Effect.flatMap((ledger) => metrics(false, ledger)),
          ),
    ),
    Effect.map(({ ledger: _ledger, ...result }) => result),
  );
};

// --- Capsule -----------------------------------------------------------------------------------

/** An offline encrypted `.html` file. It needs no host and no ledger. The key is returned apart. */
export const exportCapsule = (input: PublishE2eeInput, config: PublicConfig, now: Date) =>
  sealDocument(input, now).pipe(
    Effect.map(({ envelope, shareId, key, expiresAt }) => ({
      html: buildShellHtml({ envelope, publicKeys: config.publicKeys }),
      shareId,
      key,
      expiresAt,
    })),
  );

// --- Sandbox runner deploy ---------------------------------------------------------------------

/** Create (if missing) and deploy the stateless cross-origin sandbox Pages project. */
export const deploySandbox = (ops: Ops, sandboxProject: string) =>
  Effect.gen(function* () {
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(sandboxProject)) {
      return yield* usage(
        "The sandbox project name must be lower case letters, digits and hyphens.",
      );
    }
    const target: PagesTarget = { ...ops.target, project: sandboxProject };
    const ensured = yield* ensureProject(target);
    const allowedOrigins = allowedParentOrigins(ops.config);
    const deployment = yield* deploy(target, buildSandboxSite(allowedOrigins), ops.pages);
    const origin = `https://${ensured.subdomain}`;
    return {
      project: sandboxProject,
      created: ensured.created,
      deploymentId: deployment.id,
      origin,
      runnerUrl: `${origin}/${SANDBOX_RUNNER_ROUTE}`,
      allowedOrigins,
    };
  });

// --- Read-only views ---------------------------------------------------------------------------

export const listShares = (ledger: Ledger) =>
  ledger.entries.map(({ shareId, mode, slug, status, publishedAt, expiresAt }) => ({
    shareId,
    mode,
    slug: slug ?? null,
    status,
    publishedAt,
    expiresAt,
  }));
