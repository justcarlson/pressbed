/**
 * The `Store` service: row-native SQLite metadata plus immutable draft files.
 *
 * Opening a data folder runs the same steps as `tailplan_server.Store.__init__`, minus the O(N)
 * `load_meta()` reload: private folders, WAL and pragmas, the v1 to v4 migration, path rebasing for a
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
import { ensureBlobSchema, type BlobStoreShape } from "./blob-store.ts";
import type { AuthConfig, Identity } from "./rbac.ts";
import * as dashboard from "./dashboard.ts";
import { makeDb, type Db } from "./db.ts";
import * as drafts from "./drafts.ts";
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

const bindDb =
  <Args extends ReadonlyArray<unknown>, Result>(db: Db, run: (db: Db, ...args: Args) => Result) =>
  (...args: Args): Result =>
    run(db, ...args);

const bindCtx =
  <Args extends ReadonlyArray<unknown>, Result>(
    ctx: DraftsCtx,
    run: (ctx: DraftsCtx, ...args: Args) => Result,
  ) =>
  (...args: Args): Result =>
    run(ctx, ...args);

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
    // Only the object path is read from each row: no document is parsed.
    const objects = yield* db.all<{ readonly path: string | null }>(
      "SELECT json_extract(doc, '$.currentObject') AS path FROM drafts",
    );
    for (const object of objects) {
      if (object.path === null || !(yield* ctx.blobs.isObject(object.path))) {
        return yield* new StorageError({ message: "Recorded draft object is unavailable." });
      }
    }
    if (writable && !(yield* ctx.blobs.ready)) {
      return yield* new StorageError({ message: "Draft storage is not writable." });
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
      "SELECT doc FROM drafts WHERE deleted_at IS NULL ORDER BY rowid",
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

    // Drafts: read.
    // Python `resolve_draft`: a live draft only. Internal helpers use `drafts.resolveDraft`, which
    // also returns a deleted draft (`_resolve_ref`).
    resolveDraft: (ref: string) =>
      Effect.map(drafts.resolveDraft(db, ref), (draft) =>
        draft === undefined || truthy(draft["deletedAt"]) ? undefined : draft,
      ),
    findBySlug: bindDb(db, drafts.findBySlug),
    getPage: bindCtx(ctx, drafts.getPage),
    getSource: bindCtx(ctx, drafts.getSource),
    slugStatus: bindDb(db, drafts.slugStatus),
    publicDraft: drafts.publicDraft,
    listDrafts: bindCtx(ctx, drafts.listDrafts),
    foreignLiveDrafts: bindDb(db, drafts.foreignLiveDrafts),
    draftDetail: bindCtx(ctx, drafts.draftDetail),
    draftDetailAny: bindCtx(ctx, drafts.draftDetailAny),
    allLiveDrafts,
    grantedDraftIds: bindDb(db, drafts.grantedDraftIds),

    // Drafts: edit.
    setFavorite: bindCtx(ctx, drafts.setFavorite),
    setArchived: bindCtx(ctx, drafts.setArchived),
    setTags: bindCtx(ctx, drafts.setTags),
    patchDraft: bindCtx(ctx, drafts.patchDraft),
    bulkUpdate: bindCtx(ctx, drafts.bulkUpdate),
    changeDraft: bindDb(db, drafts.changeDraft),

    // Dashboard and search.
    safeSnippet: dashboard.safeSnippet,
    searchFts: bindCtx(ctx, dashboard.searchFts),
    queryDashboard: bindCtx(ctx, dashboard.queryDashboard),

    // Accounts and API keys.
    account: bindDb(db, accounts.accountRecord),
    accountName: bindDb(db, accounts.accountName),
    identityAccount: bindDb(db, accounts.identityAccount),
    ensureAccount: bindDb(db, accounts.ensureAccount),
    authenticate: bindDb(db, accounts.authenticate),
    createKey: bindDb(db, accounts.createKey),
    listKeys: bindDb(db, accounts.listKeys),
    revokeKey: bindDb(db, accounts.revokeKey),

    // Principals and sessions.
    principal: bindDb(db, accounts.principal),
    upsertPrincipal: bindDb(db, accounts.upsertPrincipal),
    linkPrincipal: bindDb(db, accounts.linkPrincipal),
    principalAccountIdsByEmail: bindDb(db, accounts.principalAccountIdsByEmail),
    accountPrincipal: bindDb(db, accounts.accountPrincipal),
    listPrincipals: bindDb(db, accounts.listPrincipals),
    createSession: bindDb(db, accounts.createSession),
    sessionByHash: bindDb(db, accounts.sessionByHash),
    sessionRecord: bindDb(db, accounts.sessionRecord),
    revokeSession: bindDb(db, accounts.revokeSession),
    revokePrincipalSessions: bindDb(db, accounts.revokePrincipalSessions),

    // Device and connect codes.
    startDeviceLogin: bindDb(db, accounts.startDeviceLogin),
    createConnectCode: bindDb(db, accounts.createConnectCode),
    deviceLogin: bindDb(db, accounts.deviceLogin),
    decideDeviceLogin: bindDb(db, accounts.decideDeviceLogin),
    pollDeviceLogin: bindDb(db, accounts.pollDeviceLogin),

    // Sharing.
    listGrants: bindDb(db, sharing.listGrants),
    recentGrantPrincipals: bindDb(db, sharing.recentGrantPrincipals),
    addGrant: bindDb(db, sharing.addGrant),
    removeGrant: bindDb(db, sharing.removeGrant),
    grantsMatching: bindDb(db, sharing.grantsMatching),
    setSharing: bindDb(db, sharing.setSharing),
    sharingRoster: bindDb(db, sharing.sharingRoster),
    sharingDirectory: (
      auth: AuthConfig,
      identity: Identity | null,
      draft?: Doc,
      roster?: sharing.Roster,
    ) => sharing.sharingDirectory(db, auth, identity, draft, roster),
    seenBy: bindDb(db, sharing.seenBy),
    draftViewers: bindDb(db, accounts.draftViewers),

    // Audit.
    audit: record,
    listAudit: bindDb(db, accounts.listAudit),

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
  ): Layer.Layer<Store, StorageError, Audit | FileSystem.FileSystem | Path.Path> {
    return Layer.unwrap(
      Effect.tryPromise({ try: () => import("./node-layer.ts"), catch: unavailable }).pipe(
        Effect.map((node) => node.nodeStoreLayer(dataDir)),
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
