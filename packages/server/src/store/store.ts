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
import { Context, Effect, FileSystem, Layer } from "effect";
import type { Path } from "effect";
import * as Client from "effect/sql/SqlClient";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { join, resolve } from "node:path";
import { Audit, type AuditActor } from "@pressbed/core/audit";
import { resolveDbPath } from "@pressbed/core/brand";
import * as accounts from "./accounts.ts";
import type { AuthConfig, Identity } from "./rbac.ts";
import * as dashboard from "./dashboard.ts";
import { makeDb, type Db } from "./db.ts";
import * as drafts from "./drafts.ts";
import type { DraftsCtx } from "./drafts.ts";
import { StorageError } from "./errors.ts";
import { chmodPrivateFile, ensurePrivateDir, isRegularFile, probeWritable } from "./files.ts";
import { SCHEMA_VERSION, prepareDatabase, readUserVersion } from "./schema.ts";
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
const checkReady = (ctx: DraftsCtx, root: string): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const { db } = ctx;
    const check = yield* db.all<{ readonly quick_check: string }>("PRAGMA quick_check");
    if (check.length !== 1 || check[0]?.quick_check !== "ok") {
      return yield* integrityFailed();
    }
    if ((yield* readUserVersion(db)) !== SCHEMA_VERSION) {
      return yield* new StorageError({
        message: "Metadata database has an unexpected schema version.",
      });
    }
    // Python writes the schema version inside a write transaction: this proves the database takes writes.
    yield* db.tx(db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`));
    // Only the object path is read from each row: no document is parsed.
    const objects = yield* db.all<{ readonly path: string | null }>(
      "SELECT json_extract(doc, '$.currentObject') AS path FROM drafts",
    );
    for (const object of objects) {
      if (object.path === null || !(yield* isRegularFile(object.path))) {
        return yield* new StorageError({ message: "Recorded draft object is unavailable." });
      }
    }
    if (!(yield* probeWritable(root))) {
      return yield* new StorageError({ message: "Draft storage is not writable." });
    }
  });

const buildStore = (db: Db, root: string, audit: Context.Service.Shape<typeof Audit>) => {
  const ctx: DraftsCtx = { db, draftsDir: join(root, "drafts") };

  const record = (input: AuditCall): Effect.Effect<Doc, StorageError> =>
    Effect.gen(function* () {
      const outcome = input.outcome ?? "success";
      const row = yield* accounts.insertAuditRow(db, { ...input, outcome });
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
    draftsDir: ctx.draftsDir,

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
    checkReady: checkReady(ctx, root),
  };
};

export type StoreShape = ReturnType<typeof buildStore>;

const unavailable = (): StorageError =>
  new StorageError({ message: "Metadata database is unavailable or unreadable." });

export class Store extends Context.Service<Store, StoreShape>()("@pressbed/server/Store") {
  /** Open `dataDir` as a Store. Fails with `StorageError` when the folder or database is unusable. */
  static layer(
    dataDir: string,
  ): Layer.Layer<Store, StorageError, Audit | FileSystem.FileSystem | Path.Path> {
    const root = resolve(dataDir);
    return Layer.unwrap(
      Effect.gen(function* () {
        // Check before anything is created: an empty `pressbed.db` would hide a pre-SQLite folder.
        const fs = yield* FileSystem.FileSystem;
        const filename = yield* resolveDbPath(root).pipe(Effect.mapError(unavailable));
        const hasDatabase = yield* fs.exists(filename).pipe(Effect.mapError(unavailable));
        const hasLegacy = yield* fs
          .exists(join(root, "metadata.json"))
          .pipe(Effect.mapError(unavailable));
        if (!hasDatabase && hasLegacy) {
          return yield* new StorageError({
            message: "Found a legacy metadata.json and no SQLite database. Migrate it first.",
          });
        }
        yield* ensurePrivateDir(join(root, "drafts"));
        yield* ensurePrivateDir(root);
        const sqlite = SqliteClient.layer({ filename }).pipe(
          Layer.catchTag("SqlError", () => Layer.effectContext(Effect.fail(unavailable()))),
        );
        return Layer.effect(Store, openStore(root, filename)).pipe(Layer.provide(sqlite));
      }),
    );
  }
}

const openStore = (root: string, dbPath: string) =>
  Effect.gen(function* () {
    const sql = yield* Client.SqlClient;
    const audit = yield* Audit;
    const db = makeDb(sql);
    const ctx: DraftsCtx = { db, draftsDir: join(root, "drafts") };
    yield* prepareDatabase(db);
    yield* drafts.rebaseDatabasePaths(ctx);
    yield* drafts.backfillSearch(ctx);
    yield* chmodPrivateFile(dbPath);
    return Store.of(buildStore(db, root, audit));
  });
