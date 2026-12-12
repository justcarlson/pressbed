/**
 * The `Store` service: row-native SQLite metadata plus immutable draft files.
 *
 * Opening a data folder runs the same steps as `tailplan_server.Store.__init__`, minus the O(N)
 * `load_meta()` reload: private folders, WAL and pragmas, the v1 to v5 migration, path rebasing for a
 * relocated folder, and a search index backfill. Every method after that is a targeted row query.
 *
 * `Store.layer(dataDir)` needs `Audit` (from `@pressbed/core`), `FileSystem` and `Path`. The database
 * file is `pressbed.db`, or an existing `tailplan.db` opened in place.
 */
import { Context, Effect, Layer, Semaphore } from "effect";
import type { FileSystem, Path } from "effect";
import * as Client from "effect/sql/SqlClient";
import { Audit, type AuditActor } from "@pressbed/core/audit";
import * as accounts from "./accounts.ts";
import * as assets from "./assets.ts";
import * as sites from "./sites.ts";
import { ensureBlobSchema, type BlobStoreShape } from "./blob-store.ts";
import type { AuthConfig, Identity } from "./rbac.ts";
import * as dashboard from "./dashboard.ts";
import { makeDb, type Db } from "./db.ts";
import * as drafts from "./drafts.ts";
import * as ingest from "./ingest.ts";
import { withCards } from "./cards.ts";
import { assetView } from "./ingest-queue.ts";
import * as prefs from "./prefs.ts";
import type { DraftsCtx } from "./drafts.ts";
import { StorageError } from "./errors.ts";
import {
  SCHEMA_VERSION,
  prepareDatabase,
  readUserVersion,
  writeUserVersion,
  type VersionStore,
} from "./schema.ts";
import * as sharing from "./sharing.ts";
import { upsertDraft, type UpsertInput } from "./upsert.ts";
import { truthy, type Doc } from "./util.ts";

/** One audit event as the server calls it. */
export interface AuditCall {
  readonly event: string;
  readonly actor?: AuditActor | null | undefined;
  readonly targetType?: string | null | undefined;
  readonly targetId?: string | null | undefined;
  readonly outcome?: string | undefined;
  readonly detail?: unknown;
  /** `false` logs the event but writes no row: a read-only server must not write. */
  readonly persist?: boolean | undefined;
}

/** Fix the first argument of a store function: the database or the drafts context. */
const bind =
  <Target, Args extends ReadonlyArray<unknown>, Result>(
    target: Target,
    run: (target: Target, ...args: Args) => Result,
  ) =>
  (...args: Args): Result =>
    run(target, ...args);

const integrityFailed = (): StorageError =>
  new StorageError({ message: "Metadata database failed its integrity check." });

/** `check_ready`: integrity, schema version, current draft objects and a writable folder. */
/** `writable: false` skips the two probes that write, for a store behind the READ_ONLY fence. */
const checkReady = (
  ctx: DraftsCtx,
  versions: VersionStore,
  writable: boolean,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const { db } = ctx;
    const check = yield* db.all<{ readonly quick_check: string }>("PRAGMA quick_check");
    if (check.length !== 1 || check[0]?.quick_check !== "ok") {
      return yield* integrityFailed();
    }
    if ((yield* readUserVersion(db, versions)) !== SCHEMA_VERSION) {
      return yield* new StorageError({
        message: "Metadata database has an unexpected schema version.",
      });
    }
    // Python writes the schema version inside a write transaction: this proves the database takes writes.
    if (writable) {
      yield* db.tx(writeUserVersion(db, SCHEMA_VERSION, versions));
    }
    // Only the object path is read from each row: no document is parsed. A file, media or site
    // draft has no page object: the content store probe below covers it.
    const objects = yield* db.all<{ readonly path: string | null }>(
      "SELECT json_extract(doc, '$.currentObject') AS path FROM drafts" +
        " WHERE COALESCE(kind, 'doc') = 'doc'",
    );
    for (const object of objects) {
      if (object.path === null || !(yield* ctx.blobs.isObject(object.path))) {
        return yield* new StorageError({ message: "Recorded draft object is unavailable." });
      }
    }
    if (writable && !(yield* ctx.blobs.ready)) {
      return yield* new StorageError({ message: "Draft storage is not writable." });
    }
    if (writable && !(yield* ctx.blobs.contentReady)) {
      return yield* new StorageError({ message: "Blob storage is not writable." });
    }
  });

const buildStore = (
  ctx: DraftsCtx,
  root: string,
  versions: VersionStore,
  audit: Context.Service.Shape<typeof Audit>,
) => {
  const { db } = ctx;

  const record = (input: AuditCall): Effect.Effect<Doc, StorageError> =>
    Effect.gen(function* () {
      const outcome = input.outcome ?? "success";
      const row =
        input.persist === false ? {} : yield* accounts.insertAuditRow(db, { ...input, outcome });
      yield* audit.emit({
        event: input.event,
        actor: input.actor,
        targetType: input.targetType,
        targetId: input.targetId,
        outcome,
        detail: input.detail,
      });
      return row;
    });

  const allLiveDrafts: Effect.Effect<Array<Doc>, StorageError> = Effect.gen(function* () {
    const rows = yield* db.all<{ readonly doc: string }>(
      "SELECT doc FROM drafts WHERE deleted_at IS NULL AND trashed_at IS NULL ORDER BY rowid",
    );
    return yield* Effect.forEach(rows, (row) => drafts.decodeDraft(row.doc));
  });

  return {
    root,
    /** The storage layer of the page objects: disk, Durable Object SQLite or R2. */
    blobs: ctx.blobs,
    /** The row-level SQL helper, for snapshots and tooling. */
    db,
    /** Rewrite `currentObject` to this storage's refs, checking each object (after a snapshot import). */
    rebasePaths: drafts.rebaseDatabasePaths(ctx),
    /**
     * The one writer lock: every operation that stores page objects and then commits rows holds it,
     * and so does a snapshot import, which clears and fills the object store.
     */
    writeLock: ctx.writeLock,
    /** Where the schema version lives: `PRAGMA user_version` or the `schema_meta` row. */
    versions,

    // Drafts: write.
    upsert: (input: UpsertInput) => upsertDraft(ctx, input),

    // Content: blobs, resumable uploads, file drafts, the trash and the sweep.
    checkBlobs: bind(ctx, assets.checkBlobs),
    putBlob: bind(ctx, assets.putBlob),
    createUploadSession: bind(ctx, assets.createUploadSession),
    putUploadPart: bind(ctx, assets.putUploadPart),
    completeUpload: bind(ctx, assets.completeUpload),
    commitFile: bind(ctx, assets.commitFile),
    commitSite: bind(ctx, sites.commitSite),
    listSiteFiles: bind(ctx, sites.listSiteFiles),
    listArchiveEntries: bind(ctx, sites.listArchiveEntries),
    siteAsset: bind(ctx, sites.siteAsset),
    liveSite: bind(ctx, sites.liveSite),
    assetView: (draft: Doc, baseUrl: string) => assetView(db, draft, baseUrl),
    /** The draft with its card fields: provenance, pipeline counters and card image. */
    cardOf: (draft: Doc, baseUrl: string) =>
      Effect.map(withCards(db, [draft], baseUrl), (rows) => rows[0] ?? draft),
    claimJobs: bind(ctx, ingest.claimJobs),
    heartbeatJob: bind(ctx, ingest.heartbeatJob),
    completeJob: bind(ctx, ingest.completeJob),
    putDerivative: bind(ctx, ingest.putDerivative),
    derivativeOf: bind(ctx, ingest.derivativeOf),
    jobSource: bind(ctx, ingest.jobSource),
    ingestStatus: () => ingest.ingestStatus(ctx),
    reindexDraft: bind(ctx, ingest.reindexDraft),
    trashDraft: bind(ctx, assets.trashDraft),
    restoreDraft: bind(ctx, assets.restoreDraft),
    purgeDraft: bind(ctx, assets.purgeDraft),
    sweepExpiredAndBlobs: bind(ctx, assets.sweep),

    // Drafts: read.
    // Python `resolve_draft`: a live draft only. Internal helpers use `drafts.resolveDraft`, which
    // also returns a deleted draft (`_resolve_ref`).
    resolveDraft: (ref: string) =>
      Effect.map(drafts.resolveDraft(db, ref), (draft) =>
        draft === undefined || truthy(draft["deletedAt"]) ? undefined : draft,
      ),
    findBySlug: bind(db, drafts.findBySlug),
    getPage: bind(ctx, drafts.getPage),
    getSource: bind(ctx, drafts.getSource),
    slugStatus: bind(db, drafts.slugStatus),
    publicDraft: drafts.publicDraft,
    listDrafts: bind(ctx, drafts.listDrafts),
    foreignLiveDrafts: bind(db, drafts.foreignLiveDrafts),
    draftDetail: bind(ctx, drafts.draftDetail),
    draftDetailAny: bind(ctx, drafts.draftDetailAny),
    allLiveDrafts,

    // Drafts: edit.
    setFavorite: bind(ctx, drafts.setFavorite),
    setArchived: bind(ctx, drafts.setArchived),
    setTags: bind(ctx, drafts.setTags),
    patchDraft: bind(ctx, drafts.patchDraft),
    bulkUpdate: bind(ctx, drafts.bulkUpdate),
    changeDraft: bind(db, drafts.changeDraft),

    // Dashboard and search.
    searchFts: bind(ctx, dashboard.searchFts),
    queryDashboard: bind(ctx, dashboard.queryDashboard),

    // Per-user display preferences.
    getPrefs: bind(db, prefs.getPrefs),
    setPrefs: bind(db, prefs.setPrefs),

    // Accounts and API keys.
    account: bind(db, accounts.accountRecord),
    accountName: bind(db, accounts.accountName),
    identityAccount: bind(db, accounts.identityAccount),
    ensureAccount: bind(db, accounts.ensureAccount),
    authenticate: bind(db, accounts.authenticate),
    createKey: bind(db, accounts.createKey),
    listKeys: bind(db, accounts.listKeys),
    revokeKey: bind(db, accounts.revokeKey),

    // Principals and sessions.
    principal: bind(db, accounts.principal),
    upsertPrincipal: bind(db, accounts.upsertPrincipal),
    linkPrincipal: bind(db, accounts.linkPrincipal),
    accountPrincipal: bind(db, accounts.accountPrincipal),
    listPrincipals: bind(db, accounts.listPrincipals),
    createSession: bind(db, accounts.createSession),
    sessionByHash: bind(db, accounts.sessionByHash),
    sessionRecord: bind(db, accounts.sessionRecord),
    revokeSession: bind(db, accounts.revokeSession),
    revokePrincipalSessions: bind(db, accounts.revokePrincipalSessions),

    // Device and connect codes.
    startDeviceLogin: bind(db, accounts.startDeviceLogin),
    createConnectCode: bind(db, accounts.createConnectCode),
    deviceLogin: bind(db, accounts.deviceLogin),
    decideDeviceLogin: bind(db, accounts.decideDeviceLogin),
    pollDeviceLogin: bind(db, accounts.pollDeviceLogin),

    // Sharing.
    listGrants: bind(db, sharing.listGrants),
    recentGrantPrincipals: bind(db, sharing.recentGrantPrincipals),
    addGrant: bind(db, sharing.addGrant),
    removeGrant: bind(db, sharing.removeGrant),
    grantsMatching: bind(db, sharing.grantsMatching),
    setSharing: bind(db, sharing.setSharing),
    sharingRoster: bind(db, sharing.sharingRoster),
    sharingDirectory: (
      auth: AuthConfig,
      identity: Identity | null,
      draft?: Doc,
      roster?: sharing.Roster,
    ) => sharing.sharingDirectory(db, auth, identity, draft, roster),
    seenBy: bind(db, sharing.seenBy),

    // Audit.
    audit: record,
    listAudit: bind(db, accounts.listAudit),

    // Health.
    checkReady: checkReady(ctx, versions, true),
    /** Readiness for a read-only server: every check except the ones that write. */
    checkReadable: checkReady(ctx, versions, false),
  };
};

export type StoreShape = ReturnType<typeof buildStore>;

export const unavailable = (): StorageError =>
  new StorageError({ message: "Metadata database is unavailable or unreadable." });

/** How to open a Store over an existing `SqlClient`. */
export interface StoreOptions {
  /** The data folder on Node; a label (any text) on Workers. */
  readonly root: string;
  /** The page objects: a ready store, or one built from the open database. */
  readonly blobs: BlobStoreShape | ((db: Db) => BlobStoreShape);
  /** `pragma` on Node SQLite, `table` on Durable Object SQLite. */
  readonly versions: VersionStore;
  /** Runs after the schema is ready, for example to set the database file mode. */
  readonly afterOpen?: Effect.Effect<void>;
}

export class Store extends Context.Service<Store, StoreShape>()("@pressbed/server/Store") {
  /**
   * Open `dataDir` as a Store on local disk and Node SQLite. Fails with `StorageError` when the
   * folder or database is unusable. The Node pieces load on first use, so a Worker bundle that
   * stubs `node-layer.ts` never pulls in `node:fs`.
   */
  static layer(
    dataDir: string,
    blobDir?: string,
  ): Layer.Layer<Store, StorageError, Audit | FileSystem.FileSystem | Path.Path> {
    return Layer.unwrap(
      Effect.tryPromise({ try: () => import("./node-layer.ts"), catch: unavailable }).pipe(
        Effect.map((node) => node.nodeStoreLayer(dataDir, blobDir)),
      ),
    );
  }

  /** Open a Store over a `SqlClient` in the context (Node SQLite or Durable Object SQLite). */
  static layerWith(
    options: StoreOptions,
  ): Layer.Layer<Store, StorageError, Audit | Client.SqlClient> {
    return Layer.effect(Store, openStore(options));
  }
}

const openStore = (options: StoreOptions) =>
  Effect.gen(function* () {
    const sql = yield* Client.SqlClient;
    const audit = yield* Audit;
    const db = makeDb(sql);
    const blobs = typeof options.blobs === "function" ? options.blobs(db) : options.blobs;
    const writeLock = yield* Semaphore.make(1);
    const ctx: DraftsCtx = { db, blobs, writeLock };
    yield* prepareDatabase(db, options.versions);
    if (blobs.kind === "portable" && options.versions === "table") {
      yield* ensureBlobSchema(db);
    }
    yield* drafts.rebaseDatabasePaths(ctx);
    yield* drafts.backfillSearch(ctx);
    if (options.afterOpen !== undefined) {
      yield* options.afterOpen;
    }
    return Store.of(buildStore(ctx, options.root, options.versions, audit));
  });
