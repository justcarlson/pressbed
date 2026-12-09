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
import { Cause, Effect, Exit, Option, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { configPath } from "./config.ts";
import type { LoadedConfig } from "./config.ts";
import { encryptEnvelope, generateDocKey, generateShareId } from "./crypto.ts";
import type { Signer } from "./crypto.ts";
import { buildShellHtml } from "./decryptor-shell.ts";
import { neutralizeLinks } from "./html-prep.ts";
import type { PreparedDoc } from "./html-prep.ts";
import {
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
  CryptoError,
  HostKey,
  Ledger,
  LedgerEntry,
  LedgerError,
  PrepError,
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

const trackDeployment = (ledger: Ledger, deploymentId: string): Ledger => ({
  ...ledger,
  entries: ledger.entries.map((entry) =>
    entry.status === "active"
      ? {
          ...entry,
          deploymentIds: [...new Set([...entry.deploymentIds, deploymentId])].slice(
            -MAX_TRACKED_DEPLOYMENTS,
          ),
        }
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

/** The host key of a share: its own, else `s` for Mode 1 and `share` for Mode 2. */
export const hostKeyOf = (entry: Pick<LedgerEntry, "mode" | "hostKey">): HostKey =>
  entry.hostKey ?? (entry.mode === "e2ee" ? "s" : "share");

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

export interface PublishE2eeResult {
  readonly shareId: string;
  /** The URL without the key. The caller adds `#k=<key>`. */
  readonly url: string;
  readonly key: string;
  readonly expiresAt: string | null;
  readonly allowed: number;
  readonly hostKey: HostKey;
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
    const neutral = neutralizeLinks(input.doc);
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

export const publishE2ee = (
  ops: Ops,
  input: PublishE2eeInput,
): Run<PublishE2eeResult, OpsError | UsageError | ScanBlockedError | CryptoError> =>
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
      hasPassphrase: input.passphrase !== undefined && input.passphrase !== "",
    };
    yield* writeEnvelope(ops.stateDir, sealed.envelope);
    const next = upsertEntry(ledger, entry);
    yield* writeLedger(ops.stateDir, next);
    const undo = removeEnvelope(ops.stateDir, sealed.shareId).pipe(
      Effect.flatMap(() => writeLedger(ops.stateDir, ledger)),
      Effect.ignore,
    );
    // The deployment may be live once `POST /deployments` went out, so the share must stay in the
    // ledger as `revoking`. Then `revoke` and `sweep` tombstone its path and prune the deployment.
    // An interruption after the upload began is treated the same way.
    const keep = (deploymentId: string | undefined) =>
      removeEnvelope(ops.stateDir, sealed.shareId).pipe(
        Effect.flatMap(() =>
          writeLedger(ops.stateDir, revokeAttempted(next, entry, deploymentId, ops.now())),
        ),
        Effect.ignore,
      );
    const deploymentId = yield* deployAll(ops, next).pipe(
      Effect.onExit(rollbackOnExit(keep, undo)),
    );
    yield* writeLedger(ops.stateDir, trackDeployment(next, deploymentId));
    return {
      shareId: sealed.shareId,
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

export interface PublishPublicResult {
  readonly shareId: string;
  readonly slug: string;
  readonly url: string;
  readonly expiresAt: string | null;
  readonly hostKey: HostKey;
  readonly version: number;
}

export const publishPublic = (
  ops: Ops,
  input: PublishPublicInput,
): Run<PublishPublicResult, OpsError | UsageError | ScanBlockedError | CryptoError | PrepError> =>
  Effect.gen(function* () {
    const now = ops.now();
    const expiresAt = yield* expiryOf(input.ttl, now);
    if (input.slug !== undefined && !PUBLIC_SLUG_RE.test(input.slug)) {
      return yield* usage(
        "The slug must be lower case letters, digits and hyphens, at most 63 characters.",
      );
    }
    // Mode 2 has no encryption. Every finding blocks and no override applies.
    yield* scanPages(input.doc.pages, { mode: "public", rules: input.rules });
    const ledger = yield* readLedger(ops.stateDir);
    const taken = (slug: string): LedgerEntry | undefined =>
      ledger.entries.find(
        (entry) => entry.mode === "public" && entry.slug === slug && entry.status !== "dropped",
      );

    let slug = input.slug ?? slugify(input.doc.title);
    const existing = taken(slug);
    if (
      existing !== undefined &&
      input.replace &&
      input.expectedDraftId !== undefined &&
      existing.status === "active" &&
      existing.draftId !== input.expectedDraftId
    ) {
      return yield* usage(`The slug ${slug} belongs to another document.`);
    }
    if (
      existing !== undefined &&
      !(input.slug !== undefined && input.replace && existing.status === "active")
    ) {
      if (input.slug !== undefined) {
        return yield* usage(
          existing.status === "active"
            ? `The slug ${slug} is in use. Add --replace to publish a new version.`
            : `The slug ${slug} belongs to a revoked share and is not free yet.`,
        );
      }
      slug = `${slug.slice(0, 50)}-${randomSuffix()}`;
    }
    const previous = taken(slug);
    const shareId = previous?.shareId ?? generateShareId();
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
      manifestPaths: [...new Set([...(previous?.manifestPaths ?? []), ...bundle.sitePaths])].sort(),
      status: "active",
      version: (previous?.version ?? 0) + 1,
      publishedAt: now.toISOString(),
      expiresAt,
      deploymentIds: previous?.deploymentIds ?? [],
      manifestSha256: bundle.manifestSha256,
      kid: input.signer.kid,
      ...draftFieldsOf(input),
      hostKey,
    };
    // A replace overwrites the folder of the live version. Keep its files, so a failed deployment
    // puts them back and the next deployment still carries the version that is live.
    const priorFiles =
      previous === undefined ? undefined : yield* readPublicBundle(ops.stateDir, slug);
    yield* writePublicBundle(ops.stateDir, slug, bundle.files);
    const next = upsertEntry(ledger, entry);
    yield* writeLedger(ops.stateDir, next);
    const restoreFiles =
      previous === undefined
        ? removePublicBundle(ops.stateDir, slug)
        : priorFiles === undefined
          ? Effect.void
          : writePublicBundle(ops.stateDir, slug, priorFiles);
    const undo = restoreFiles.pipe(
      Effect.ignore,
      Effect.flatMap(() => writeLedger(ops.stateDir, ledger)),
      Effect.ignore,
    );
    // The deployment may be live once `POST /deployments` went out. A new share stays in the ledger
    // as `revoking`. A replace keeps the prior version and every path of both versions, so a later
    // revoke or sweep tombstones each path that was ever uploaded.
    const keep = (deploymentId: string | undefined) =>
      previous === undefined
        ? forget(ops.stateDir, entry).pipe(
            Effect.ignore,
            Effect.flatMap(() =>
              writeLedger(ops.stateDir, revokeAttempted(next, entry, deploymentId, ops.now())),
            ),
            Effect.ignore,
          )
        : restoreFiles.pipe(
            Effect.ignore,
            Effect.flatMap(() =>
              writeLedger(
                ops.stateDir,
                upsertEntry(
                  deploymentId === undefined ? ledger : trackDeployment(ledger, deploymentId),
                  {
                    ...previous,
                    manifestPaths: entry.manifestPaths,
                    deploymentIds: addId(previous.deploymentIds, deploymentId),
                  },
                ),
              ),
            ),
            Effect.ignore,
          );
    const deploymentId = yield* deployAll(ops, next).pipe(
      Effect.onExit(rollbackOnExit(keep, undo)),
    );
    yield* writeLedger(ops.stateDir, trackDeployment(next, deploymentId));
    return { shareId, slug, url: bundle.url, expiresAt, hostKey, version: entry.version };
  });

// --- Revoke and sweep --------------------------------------------------------------------------

const beginRevoke = (entry: LedgerEntry, now: Date): LedgerEntry => ({
  ...entry,
  status: "revoking",
  revokedAt: now.toISOString(),
  tombstoneUntil: new Date(now.getTime() + TOMBSTONE_DAYS * DAY_MS).toISOString(),
});

const addId = (ids: ReadonlyArray<string>, id: string | undefined): ReadonlyArray<string> =>
  id === undefined ? ids : [...new Set([...ids, id])].slice(-MAX_TRACKED_DEPLOYMENTS);

/**
 * The ledger after a deployment that may be live failed for a share that is new: the share is
 * `revoking` with its full path list and the deployment id, if known. The next revoke or sweep
 * deploys the inert bytes and prunes the deployment. The id goes into every active entry too.
 */
const revokeAttempted = (
  ledger: Ledger,
  entry: LedgerEntry,
  deploymentId: string | undefined,
  now: Date,
): Ledger =>
  upsertEntry(
    deploymentId === undefined ? ledger : trackDeployment(ledger, deploymentId),
    beginRevoke({ ...entry, deploymentIds: addId(entry.deploymentIds, deploymentId) }, now),
  );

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
    let current = ledger;
    let pending = 0;
    // A deployment that failed while it was polled sits in no entry. Any older deployment may hold
    // the revoked share, so every deployment but the live one goes, tracked or not. A failed
    // listing leaves the share `revoking` for the next sweep.
    let untracked: ReadonlyArray<string> | undefined;
    const listUntracked = Effect.gen(function* () {
      if (untracked === undefined) {
        const listing = yield* listDeployments(ops.target).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        );
        untracked =
          listing === undefined
            ? undefined
            : listing.ids.filter((id) => id !== listing.productionId);
      }
      return untracked;
    });
    for (const entry of ledger.entries.filter((item) => item.status === "revoking")) {
      if (entry.tombstoneDeployed !== true) {
        pending += 1;
        continue;
      }
      let clean = true;
      for (const id of entry.deploymentIds) {
        const outcome = yield* deleteDeployment(ops.target, id).pipe(
          Effect.catch(() => Effect.succeed("failed" as const)),
        );
        if (outcome === "active-production" || outcome === "failed") clean = false;
      }
      const others = yield* listUntracked;
      if (others === undefined) clean = false;
      else {
        for (const id of others) {
          if (entry.deploymentIds.includes(id)) continue;
          const outcome = yield* deleteDeployment(ops.target, id).pipe(
            Effect.catch(() => Effect.succeed("failed" as const)),
          );
          // The live deployment carries the inert bytes, so refusing to delete it is fine here.
          if (outcome === "failed") clean = false;
        }
      }
      const served =
        clean &&
        (yield* tombstoneServed(liveUrlOf(ops.config, entry), REVOKED_HTML).pipe(
          Effect.catch(() => Effect.succeed(false)),
        ));
      if (clean && served) {
        current = upsertEntry(current, { ...entry, status: "tombstoned", deploymentIds: [] });
      } else {
        // Nothing changes. A deleted id is "already-gone" on the next try.
        pending += 1;
      }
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
    const needsDeploy =
      force ||
      ledger.entries.some(
        (entry) => entry.status === "revoking" && entry.tombstoneDeployed !== true,
      );
    let current = ledger;
    if (needsDeploy) {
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

export const revoke = (ops: Ops, ref: string): Run<RevokeResult, OpsError | UsageError> =>
  Effect.gen(function* () {
    const ledger = yield* readLedger(ops.stateDir);
    const entry = ledger.entries.find(
      (item) =>
        item.shareId === ref ||
        (item.mode === "public" && item.slug === ref && item.status !== "dropped"),
    );
    if (entry === undefined) return yield* usage("No share matches that id or slug.");
    if (entry.status !== "active" && entry.status !== "revoking")
      return { shareId: entry.shareId, status: entry.status };
    const revoking =
      entry.status === "active" ? upsertEntry(ledger, beginRevoke(entry, ops.now())) : ledger;
    if (entry.status === "active") {
      yield* writeLedger(ops.stateDir, revoking);
      yield* forget(ops.stateDir, entry);
    }
    const done = yield* settle(ops, revoking, entry.status === "active");
    const after = done.ledger.entries.find((item) => item.shareId === entry.shareId);
    return { shareId: entry.shareId, status: after?.status ?? "revoking" };
  });

export interface RevokeByDraftResult {
  readonly shares: ReadonlyArray<RevokeResult>;
}

/**
 * Revoke every active share of one draft, such as when the draft is deleted. Each goes to
 * `revoking` and loses its secret material first; then one deployment carries all the inert bytes.
 */
export const revokeByDraft = (ops: Ops, draftId: string): Run<RevokeByDraftResult> =>
  Effect.gen(function* () {
    const ledger = yield* readLedger(ops.stateDir);
    const now = ops.now();
    const owned = ledger.entries.filter((entry) => entry.draftId === draftId);
    const starting = owned.filter((entry) => entry.status === "active");
    if (!owned.some((entry) => entry.status === "active" || entry.status === "revoking")) {
      return { shares: owned.map((entry) => ({ shareId: entry.shareId, status: entry.status })) };
    }
    let revoking = ledger;
    for (const entry of starting) revoking = upsertEntry(revoking, beginRevoke(entry, now));
    if (starting.length > 0) {
      yield* writeLedger(ops.stateDir, revoking);
      for (const entry of starting) yield* forget(ops.stateDir, entry);
    }
    const done = yield* settle(ops, revoking, starting.length > 0);
    return {
      shares: owned.map((entry) => ({
        shareId: entry.shareId,
        status:
          done.ledger.entries.find((item) => item.shareId === entry.shareId)?.status ?? "revoking",
      })),
    };
  });

export interface SweepResult {
  readonly expired: number;
  readonly dropped: number;
  readonly pending: number;
  readonly active: number;
  /** Shares whose paths still carry inert bytes: `revoking` plus `tombstoned`. */
  readonly tombstones: number;
  readonly expiredSweptTotal: number;
}

/**
 * Expire what is due, drop tombstones that have aged out, deploy once if the site changed and
 * finish pending revocations. The metrics file is written whether the sweep passes or fails.
 */
export const sweep = (
  ops: Ops,
  promFile?: string,
  promPrefix?: string,
): Run<SweepResult, OpsError> => {
  const body = Effect.gen(function* () {
    const now = ops.now();
    let ledger = yield* readLedger(ops.stateDir);
    const due = ledger.entries.filter(
      (entry) =>
        entry.status === "active" &&
        entry.expiresAt !== null &&
        Date.parse(entry.expiresAt) < now.getTime(),
    );
    const aged = ledger.entries.filter(
      (entry) =>
        entry.status === "tombstoned" &&
        entry.tombstoneUntil !== undefined &&
        Date.parse(entry.tombstoneUntil) < now.getTime(),
    );
    for (const entry of due) ledger = upsertEntry(ledger, beginRevoke(entry, now));
    for (const entry of aged) ledger = upsertEntry(ledger, { ...entry, status: "dropped" });
    const changed = due.length > 0 || aged.length > 0;
    if (changed) {
      yield* writeLedger(ops.stateDir, ledger);
      for (const entry of due) yield* forget(ops.stateDir, entry);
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
    const counters = yield* readCounters(ops.stateDir);
    return {
      expired: due.length,
      dropped: aged.length,
      pending: done.pending,
      active: done.ledger.entries.filter((entry) => entry.status === "active").length,
      tombstones: done.ledger.entries.filter(
        (entry) => entry.status === "revoking" || entry.status === "tombstoned",
      ).length,
      expiredSweptTotal: counters.expiredSweptTotal,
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
              ...(promPrefix === undefined ? {} : { prefix: promPrefix }),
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
            Effect.catch(() => Effect.succeed({ version: 1 as const, entries: [] })),
            Effect.flatMap((ledger) => metrics(false, ledger)),
          ),
    ),
    Effect.map(({ ledger: _ledger, ...result }) => result),
  );
};

// --- Capsule -----------------------------------------------------------------------------------

export interface CapsuleResult {
  readonly html: string;
  readonly shareId: string;
  readonly key: string;
  readonly expiresAt: string | null;
}

/** An offline encrypted `.html` file. It needs no host and no ledger. The key is returned apart. */
export const exportCapsule = (input: PublishE2eeInput, config: PublicConfig, now: Date) =>
  Effect.gen(function* () {
    const sealed = yield* sealDocument(input, now);
    return {
      html: buildShellHtml({ envelope: sealed.envelope, publicKeys: config.publicKeys }),
      shareId: sealed.shareId,
      key: sealed.key,
      expiresAt: sealed.expiresAt,
    } satisfies CapsuleResult;
  });

// --- Sandbox runner deploy ---------------------------------------------------------------------

export interface DeploySandboxResult {
  readonly project: string;
  readonly created: boolean;
  readonly deploymentId: string;
  readonly origin: string;
  readonly runnerUrl: string;
  readonly allowedOrigins: ReadonlyArray<string>;
}

/** Create (if missing) and deploy the stateless cross-origin sandbox Pages project. */
export const deploySandbox = (
  ops: Ops,
  sandboxProject: string,
): Run<DeploySandboxResult, PagesError | UsageError> =>
  Effect.gen(function* () {
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(sandboxProject)) {
      return yield* usage(
        "The sandbox project name must be lower case letters, digits and hyphens.",
      );
    }
    const target: PagesTarget = { ...ops.target, project: sandboxProject };
    const ensured = yield* ensureProject(target);
    const allowedOrigins = allowedParentOrigins(ops.config);
    const files = buildSandboxSite(allowedOrigins);
    const deployment = yield* deploy(target, files, ops.pages);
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

export interface ListedShare {
  readonly shareId: string;
  readonly mode: LedgerEntry["mode"];
  readonly slug: string | null;
  readonly status: LedgerEntry["status"];
  readonly publishedAt: string;
  readonly expiresAt: string | null;
}

export const listShares = (ledger: Ledger): ReadonlyArray<ListedShare> =>
  ledger.entries.map((entry) => ({
    shareId: entry.shareId,
    mode: entry.mode,
    slug: entry.slug ?? null,
    status: entry.status,
    publishedAt: entry.publishedAt,
    expiresAt: entry.expiresAt,
  }));
