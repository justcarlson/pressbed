/**
 * Cartridge host for the server's artifact, prompt, chat and comment capabilities.
 *
 * A cartridge sees its host only through the `ArtifactHost` ports. This file builds those ports
 * from the `Store` for one caller, adds the `Authorize` policy, and offers the row-only purge that
 * `destroyCartridge` needs. Nothing here drops a table, so `PRAGMA user_version` never moves.
 */
import { artifactDocsCartridge } from "@pressbed/artifact-docs";
import { agentChatCartridge } from "@pressbed/agent-chat";
import { commentsCartridge } from "@pressbed/comments";
import { editorsCartridge } from "@pressbed/editors";
import { exportStaticCartridge } from "@pressbed/export-static/cartridge";
import {
  ArtifactConflict,
  ArtifactFault,
  ArtifactForbidden,
  ArtifactHost,
  ArtifactLimit,
  ArtifactNotFound,
  nativePrompts,
  reindexPrompt,
  storePrompt,
} from "@pressbed/artifact-docs";
import type {
  Access,
  Artifact,
  CommitInput,
  FileMeta,
  HostService,
  NewBlob,
  PromptChange,
  Sql,
  VersionInfo,
} from "@pressbed/artifact-docs";
import {
  activeCapabilities,
  AuthorizationDenied,
  Authorize,
  destroyCartridge,
  InvalidInput,
  toMcpTools,
} from "@pressbed/capability";
import type {
  AnyCapability,
  AnyContract,
  CartridgeSpec,
  Disposition,
  McpToolSpec,
  RowPurge,
} from "@pressbed/capability";
import { appendEvent, deletePayload, headPayload, realtimeCartridge } from "@pressbed/realtime";
import { Clock, Effect, Layer, Option, Predicate, Schema, Stream } from "effect";
import type { ContentLimits } from "./store/assets.ts";
import { refreshRefCount } from "./store/assets.ts";
import { indexNames } from "./store/ingest-queue.ts";
import { blobKey } from "./store/blob-store.ts";
import type { Db } from "./store/db.ts";
import {
  draftIdOf,
  insertVersionRow,
  saveDraftRow,
  normalizeTagList,
  syncTagRows,
} from "./store/drafts.ts";
import {
  canComment,
  canEdit,
  canInteract,
  canPublish,
  canView,
  draftRole,
  draftWorkspace,
  isOwner,
  publishWorkspaces,
  VISIBILITY_RANK,
} from "./store/rbac.ts";
import type { AuthConfig, Grant, Identity } from "./store/rbac.ts";
import { siteTypeOf } from "./store/sites.ts";
import type { StoreShape } from "./store/store.ts";
import {
  asDoc,
  asInt,
  asString,
  asStringArray,
  cleanText,
  isoFromMillis,
  newId,
  parseDoc,
  truthy,
} from "./store/util.ts";
import type { Doc } from "./store/util.ts";
import { DraftDispatch, draftCapabilities } from "./http/routes/draft-capabilities.ts";
import type { Env as DispatchEnv } from "./http/routes/draft-capabilities.ts";
import { messageOf } from "./http/routes/capability-glue.ts";

/** What the host reads from the server. */
export interface HostEnv {
  readonly store: StoreShape;
  readonly auth: AuthConfig;
  readonly limits: ContentLimits;
  /** A key for one purpose, derived from the server secret. Cartridges sign with it. */
  readonly kdf: (purpose: string) => string;
  /** Tells the event hub to fan out what a commit just logged. */
  readonly notify?: Effect.Effect<void> | undefined;
}

/** The authenticated caller of one request. `thread` names the agent thread behind a turn token. */
export interface HostCaller {
  readonly identity: Identity & { readonly accountId: string };
  readonly thread?: string | undefined;
  /** The key scope. A `turn` caller reaches the listed tools and `boundDraftId` only. */
  readonly scope?: "ro" | "rw" | "turn" | "node" | undefined;
  /** The one artifact a `turn` caller is bound to, as a draft id. */
  readonly boundDraftId?: string | undefined;
  /**
   * A passive Tailscale reader (the read bridge). Its `accountId` is a lease key, not an account, so
   * it owns no `users/<name>` documents: the host sees it with an empty principal.
   */
  readonly passive?: boolean | undefined;
}

/** A turn caller sees nothing but its own artifact, whatever a ref, copy source or list says. */
const reaches = (caller: HostCaller, artifactId: string): boolean =>
  caller.scope !== "turn" ||
  (caller.boundDraftId !== undefined && caller.boundDraftId === artifactId);

/** The cartridge for a disposition. A `disabled` or `removed` cartridge serves nothing. */
export const artifactCartridge = (disposition: Disposition = "enabled") =>
  artifactDocsCartridge(disposition);

/**
 * The realtime cartridge for a disposition. It serves routes, not tools, so it adds no capability;
 * a `disabled` or `removed` one turns its routes off.
 */
export const eventsCartridge = (disposition: Disposition = "enabled") =>
  realtimeCartridge(disposition);

/**
 * The cartridges a server runs: artifacts and their docs, realtime events, comment threads, and
 * agent chats.
 */
export const defaultCartridges = (
  disposition: Disposition = "enabled",
): ReadonlyArray<CartridgeSpec<unknown, unknown>> => [
  artifactCartridge(disposition),
  eventsCartridge(disposition),
  commentsCartridge(disposition),
  agentChatCartridge(disposition),
];

/** The editors cartridge: it serves nothing and owns no rows, so removing it changes no data. */
export const editorsCartridgeOf = (disposition: Disposition = "enabled") =>
  editorsCartridge(disposition);

/** The capabilities a server serves for these cartridges. */
export const servedCapabilities = (
  cartridges: ReadonlyArray<CartridgeSpec<unknown, unknown>> = defaultCartridges(),
): ReadonlyArray<AnyCapability> => cartridges.flatMap((cartridge) => activeCapabilities(cartridge));

// --- SQL ---------------------------------------------------------------------------------------

const fault = (): ArtifactFault => new ArtifactFault({ message: "Storage unavailable." });

const sqlOf = (db: Db): Sql => ({
  all: (text, params) => Effect.mapError(db.all(text, params), fault),
  get: (text, params) => Effect.mapError(db.get(text, params), fault),
  run: (text, params) => Effect.map(Effect.mapError(db.run(text, params), fault), (r) => r.changes),
  tx: (effect) => Effect.catchTag(db.tx(effect), "StorageError", () => Effect.fail(fault())),
});

// --- Artifact rows -----------------------------------------------------------------------------

interface ArtifactColumns {
  readonly artifact_type: string | null;
  readonly type_layer: string | null;
  readonly caps_json: string | null;
  readonly folder: string | null;
}

/**
 * Put the title and the file paths of an artifact's latest version in the name index, so the
 * dashboard finds it by name as it finds a site. Document bodies are indexed apart, in
 * `artifact_search`, and never a private one.
 */
const indexArtifactNames = (db: Db, draftId: string, title: string, version: number) =>
  Effect.gen(function* () {
    const paths = yield* db.all<{ readonly rel_path: string }>(
      "SELECT rel_path FROM draft_assets WHERE draft_id = ? AND version = ? ORDER BY rel_path",
      [draftId, version],
    );
    yield* indexNames(db, draftId, [title, ...paths.map((row) => row.rel_path)], undefined);
  });

const decodeCaps = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

const capsOf = (json: string | null): ReadonlyArray<string> =>
  json === null ? [] : Option.getOrElse(decodeCaps(json), () => []);

const fromDoc = (
  env: HostEnv,
  draft: Doc,
  columns: ArtifactColumns,
  visibility: string,
): Artifact | undefined =>
  columns.artifact_type === null
    ? undefined
    : {
        id: draftIdOf(draft),
        slug: asString(draft["slug"]) ?? null,
        title: asString(draft["title"]) ?? "",
        type: columns.artifact_type,
        typeLayer: columns.type_layer,
        caps: capsOf(columns.caps_json),
        folder: columns.folder,
        head: asInt(draft["latestVersionNumber"]) ?? 0,
        owner: asString(draft["accountId"]) ?? "local",
        visibility,
        createdAt: asString(draft["createdAt"]) ?? "",
        updatedAt: asString(draft["updatedAt"]) ?? "",
      };

/**
 * Interactive drafts never reach `link`: a link draft reads as `authenticated` for every role
 * check here. The sharing routes may still store `link`; this surface never grants more.
 */
const cappedVisibility = (draft: Doc, env: HostEnv): string => {
  if (env.auth.policy.privateWorkspace(draftWorkspace(draft, env.auth))) return "private";
  const raw = asString(draft["visibility"]) ?? env.auth.defaultVisibility;
  const value = raw === "link" ? "authenticated" : raw;
  const allowed = interactiveVisibilities(env);
  if (allowed.includes(value)) {
    return value;
  }
  // A known level above the cap reads as the cap; an empty or unknown value reads as private.
  return Object.hasOwn(VISIBILITY_RANK, value) ? (allowed.at(-1) ?? "private") : "private";
};

/** What an artifact may be shared as here: the server's levels without `link`. */
const interactiveVisibilities = (env: HostEnv): ReadonlyArray<string> =>
  env.auth.allowedVisibilities().filter((name) => name !== "link");

const expired = (value: unknown, nowMs: number): boolean => {
  const stamp = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return !Number.isNaN(stamp) && stamp <= nowMs;
};

const readColumns = (db: Db, draftId: string) =>
  db.get<ArtifactColumns>(
    "SELECT artifact_type, type_layer, caps_json, folder FROM drafts WHERE draft_id = ?",
    [draftId],
  );

const findArtifact = (env: HostEnv, ref: string) =>
  Effect.gen(function* () {
    const draft = yield* env.store.resolveDraft(ref);
    const nowMs = yield* Clock.currentTimeMillis;
    // A disabled, deleted or expired artifact is gone for every caller of this surface.
    if (
      draft === undefined ||
      truthy(draft["disabledAt"]) ||
      truthy(draft["deletedAt"]) ||
      expired(draft["expiresAt"], nowMs)
    ) {
      return undefined;
    }
    const columns = yield* readColumns(env.store.db, draftIdOf(draft));
    if (columns === undefined) {
      return undefined;
    }
    const artifact = fromDoc(env, draft, columns, cappedVisibility(draft, env));
    return artifact === undefined ? undefined : { draft, artifact };
  });

const grantsOf = (env: HostEnv, draftId: string) =>
  Effect.map(env.store.listGrants(draftId), (rows): ReadonlyArray<Grant> =>
    rows.map((row) => ({
      type: asString(row["type"]) ?? "",
      value: asString(row["value"]) ?? "",
      role: asString(row["role"]) ?? "",
    })),
  );

/** A draft and its grants: what a viewer's role is judged against. */
export interface DraftSnapshot {
  readonly draft: Doc;
  readonly grants: ReadonlyArray<Grant>;
}

/** The draft behind an artifact id, as this surface sees it; `undefined` when it is gone. */
export const snapshotOf = (env: HostEnv, draftId: string) =>
  Effect.mapError(
    Effect.gen(function* () {
      const found = yield* findArtifact(env, draftId);
      return found === undefined
        ? undefined
        : ({ draft: found.draft, grants: yield* grantsOf(env, draftId) } satisfies DraftSnapshot);
    }),
    fault,
  );

/** The role an identity holds on a snapshot, with the visibility cap this surface applies. */
export const roleIn = (
  env: HostEnv,
  identity: Identity | null,
  snapshot: DraftSnapshot,
): string | null =>
  draftRole(
    identity,
    { ...snapshot.draft, visibility: cappedVisibility(snapshot.draft, env) },
    snapshot.grants,
    env.auth,
  );

const accessOf = (
  env: HostEnv,
  caller: HostCaller,
  found: { readonly draft: Doc; readonly artifact: Artifact },
) =>
  Effect.gen(function* () {
    const { draft, artifact } = found;
    const grants = yield* grantsOf(env, artifact.id);
    const capped: Doc = { ...draft, visibility: artifact.visibility };
    const role = draftRole(caller.identity, capped, grants, env.auth);
    if (!canView(role)) {
      return undefined;
    }
    const access: Access = {
      artifact,
      view: true,
      comment: canComment(role),
      interact: canInteract(role),
      edit: canEdit(role),
      owner: isOwner(role),
    };
    return access;
  });

// --- Files -------------------------------------------------------------------------------------

interface VersionRow {
  readonly version_number: number | bigint;
  readonly created_at: string | null;
  readonly doc: string;
}

interface AssetRow {
  readonly version: number | bigint;
  readonly rel_path: string;
  readonly sha256: string;
  readonly size_bytes: number | bigint;
}

const versionInfo = (
  row: VersionRow,
  files: Readonly<Record<string, FileMeta>>,
): Effect.Effect<VersionInfo, ArtifactFault> =>
  Effect.map(Effect.mapError(parseDoc(row.doc, "version record"), fault), (doc): VersionInfo => ({
    n: Number(row.version_number),
    time: row.created_at ?? "",
    by: asString(doc["by"]) ?? "",
    msg: asString(doc["msg"]) ?? "",
    base: asInt(doc["base"]) ?? 0,
    caps: asStringArray(doc["caps"]),
    files,
  }));

const collectBytes = (
  stream: ReadableStream<Uint8Array>,
): Effect.Effect<Uint8Array, ArtifactFault> =>
  Effect.tryPromise({
    try: async () => new Uint8Array(await new Response(stream).arrayBuffer()),
    catch: fault,
  });

const oneChunk = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(bytes);
      controller.close();
    },
  });

const putBlobOf = (env: HostEnv, blob: NewBlob) =>
  env.store.putBlob(env.limits, blob.sha256, oneChunk(blob.bytes), null).pipe(
    Effect.catchTag("PolicyLimit", (error) =>
      Effect.fail(new ArtifactLimit({ message: messageOf(error) })),
    ),
    Effect.catch((error) =>
      Effect.fail(Predicate.isTagged(error, "ArtifactLimit") ? error : fault()),
    ),
  );

/** Called with the write lock inside the transaction that owns this version. */
const commitRows = (env: HostEnv, input: CommitInput) =>
  Effect.gen(function* () {
    const { db } = env.store;
    const found = yield* env.store.resolveDraft(input.id);
    if (found === undefined) {
      return yield* fault();
    }
    const head = asInt(found["latestVersionNumber"]) ?? 0;
    if (head !== input.expectedHead) {
      return yield* new ArtifactConflict({
        message: "The artifact changed since you read it.",
        head,
        base: input.expectedHead,
      });
    }
    const next = head + 1;
    const stamp = isoFromMillis(yield* Clock.currentTimeMillis);
    const entries = Object.entries(input.files);
    const sizeBytes = entries.reduce((sum, [, meta]) => sum + meta.size, 0);
    for (const [path, meta] of entries) {
      const known = yield* db.get("SELECT 1 AS found FROM content_blobs WHERE sha256 = ?", [
        meta.sha256,
      ]);
      if (known === undefined) {
        return yield* fault();
      }
      yield* db.run(
        "INSERT INTO draft_assets (draft_id, version, rel_path, sha256, size_bytes," +
          " mime_type) VALUES (?, ?, ?, ?, ?, ?)",
        [
          input.id,
          next,
          path,
          meta.sha256,
          meta.size,
          siteTypeOf(path) ?? "application/octet-stream",
        ],
      );
    }
    yield* insertVersionRow(db, input.id, next, {
      versionId: newId(),
      versionNumber: next,
      createdAt: stamp,
      fileSize: sizeBytes,
      fileSha256: null,
      contentHash: null,
      filename: null,
      pageCount: 0,
      fileCount: entries.length,
      eventType: "draft.version",
      msg: input.msg,
      by: input.by,
      base: input.base,
      caps: [...input.caps],
    });
    yield* saveDraftRow(db, {
      ...found,
      latestVersionNumber: next,
      fileCount: entries.length,
      sizeBytes,
      updatedAt: stamp,
    });
    yield* db.run(
      "UPDATE drafts SET kind = 'site', size_bytes = ?, caps_json = ? WHERE draft_id = ?",
      [sizeBytes, JSON.stringify(input.caps), input.id],
    );
    yield* indexArtifactNames(db, input.id, asString(found["title"]) ?? "", next);
    yield* appendEvent(db, {
      draftId: input.id,
      kind: "version",
      path: null,
      actor: input.by,
      payload: headPayload(next, asString(found["title"]) ?? ""),
      nowMs: yield* Clock.currentTimeMillis,
    });
    yield* Effect.forEach(
      new Set(entries.map(([, meta]) => meta.sha256)),
      (sha256) => refreshRefCount(db, sha256),
      { discard: true },
    );
    return next;
  });

const filesOf = (env: HostEnv): HostService["files"] => {
  const { db } = env.store;
  const versionsOf = (id: string, only?: number) =>
    Effect.gen(function* () {
      const rows = yield* Effect.mapError(
        db.all<VersionRow>(
          "SELECT version_number, created_at, doc FROM draft_versions WHERE draft_id = ?" +
            (only === undefined ? "" : " AND version_number = ?") +
            " ORDER BY version_number",
          only === undefined ? [id] : [id, only],
        ),
        fault,
      );
      const assets = yield* Effect.mapError(
        db.all<AssetRow>(
          "SELECT version, rel_path, sha256, size_bytes FROM draft_assets WHERE draft_id = ?" +
            (only === undefined ? "" : " AND version = ?"),
          only === undefined ? [id] : [id, only],
        ),
        fault,
      );
      const byVersion = new Map<number, Record<string, FileMeta>>();
      for (const asset of assets) {
        const files = byVersion.get(Number(asset.version)) ?? {};
        files[asset.rel_path] = { sha256: asset.sha256, size: Number(asset.size_bytes) };
        byVersion.set(Number(asset.version), files);
      }
      return yield* Effect.forEach(rows, (row) =>
        versionInfo(row, byVersion.get(Number(row.version_number)) ?? {}),
      );
    });

  return {
    versions: (id) => versionsOf(id),
    version: (id, n) => Effect.map(versionsOf(id, n), (rows) => rows[0]),
    readBlob: (sha256) =>
      Effect.gen(function* () {
        const stream = yield* Effect.mapError(env.store.blobs.getStream(blobKey(sha256)), fault);
        return stream === undefined ? undefined : yield* collectBytes(stream);
      }),
    commit: (input) =>
      Effect.gen(function* () {
        for (const blob of input.blobs) {
          yield* putBlobOf(env, blob);
        }
        const next = yield* env.store.writeLock
          .withPermit(db.tx(commitRows(env, input)))
          .pipe(
            Effect.catch((error) =>
              Effect.fail(Predicate.isTagged(error, "ArtifactConflict") ? error : fault()),
            ),
          );
        const created = yield* Effect.mapError(
          versionsOf(input.id, next),
          (error): ArtifactFault => error,
        );
        const [version] = created;
        return version === undefined ? yield* fault() : version;
      }),
  };
};

// --- Registry ----------------------------------------------------------------------------------

const registryOf = (env: HostEnv, caller: HostCaller): HostService["registry"] => {
  const { db } = env.store;
  // Blob uploads take their own lock. Check the captured head and doc sequence again inside the transaction.
  const prepare = (prompt: PromptChange | undefined) =>
    Effect.gen(function* () {
      if (prompt === undefined) return undefined;
      const tags =
        prompt.tags === undefined
          ? undefined
          : yield* normalizeTagList(prompt.tags).pipe(
              Effect.mapError((error) => new ArtifactLimit({ message: messageOf(error) })),
            );
      for (const blob of prompt.snapshot.blobs) yield* putBlobOf(env, blob);
      return tags;
    });
  const commitPrompt = (id: string, prompt: PromptChange, tags: readonly string[] | undefined) =>
    Effect.gen(function* () {
      if (tags !== undefined) yield* syncTagRows(db, id, tags);
      yield* storePrompt(sqlOf(db), id, caller.identity.accountId, prompt);
      yield* commitRows(env, {
        ...prompt.snapshot,
        id,
        by: caller.identity.accountId,
        msg: "Save prompt",
      });
    });
  const load = (id: string) =>
    Effect.gen(function* () {
      const found = yield* Effect.mapError(findArtifact(env, id), fault);
      return found === undefined ? yield* fault() : found;
    });
  return {
    // Only `resolveFiles` calls this, and only to follow the stored type chain of an artifact the
    // caller already reached. A type artifact is a base layer, so a turn caller may resolve it;
    // `access` and `visible` stay bound to the turn's own draft.
    find: (ref) =>
      Effect.map(Effect.mapError(findArtifact(env, ref), fault), (found) =>
        found !== undefined &&
        (found.artifact.type === "type" || reaches(caller, found.artifact.id))
          ? found.artifact
          : undefined,
      ),
    create: (input) =>
      Effect.gen(function* () {
        const tags = yield* prepare(input.prompt);
        return yield* env.store.writeLock
          .withPermit(
            db.tx(
              Effect.gen(function* () {
                const stamp = isoFromMillis(yield* Clock.currentTimeMillis);
                let id = newId();
                while (
                  (yield* db.get("SELECT 1 AS found FROM drafts WHERE draft_id = ?", [id])) !==
                  undefined
                ) {
                  id = newId();
                }
                const workspace = env.auth.policy.configured
                  ? publishWorkspaces(caller.identity, env.auth)[0]
                  : undefined;
                const personal =
                  workspace !== undefined && env.auth.policy.privateWorkspace(workspace);
                const fallback = personal
                  ? "private"
                  : env.auth.defaultVisibility === "link"
                    ? "workspace"
                    : env.auth.defaultVisibility;
                const visibility = input.visibility ?? fallback;
                if (
                  !interactiveVisibilities(env).includes(visibility) ||
                  (personal && visibility !== "private")
                ) {
                  return yield* new ArtifactLimit({
                    message: `Visibility "${visibility}" is above this server's maximum.`,
                  });
                }
                const doc: Doc = {
                  ...(workspace === undefined ? {} : { workspace }),
                  draftId: id,
                  slug: null,
                  title: cleanText(input.title) ?? id,
                  filename: null,
                  latestVersionNumber: 0,
                  createdAt: stamp,
                  updatedAt: stamp,
                  publicUrl: "",
                  accountId: input.owner,
                  description: null,
                  kind: "site",
                  mimeType: null,
                  sizeBytes: 0,
                  sha256: null,
                  fileSha256: null,
                  fileCount: 0,
                  entry: "index.html",
                  tags: tags ?? [],
                  visibility,
                };
                yield* saveDraftRow(db, doc);
                yield* db.run(
                  "UPDATE drafts SET kind = 'site', artifact_type = ?, type_layer = ?, caps_json = '[]'," +
                    " folder = ? WHERE draft_id = ?",
                  [input.type, input.typeLayer, input.folder, id],
                );
                if (input.prompt !== undefined) yield* commitPrompt(id, input.prompt, tags);
                const found = yield* findArtifact(env, id);
                if (found === undefined) {
                  return yield* fault();
                }
                if (input.prompt === undefined) {
                  yield* indexArtifactNames(db, id, found.artifact.title, found.artifact.head);
                }
                yield* appendEvent(db, {
                  draftId: id,
                  kind: "meta",
                  path: null,
                  actor: caller.identity.accountId,
                  payload: headPayload(found.artifact.head, found.artifact.title),
                  nowMs: yield* Clock.currentTimeMillis,
                });
                return found.artifact;
              }),
            ),
          )
          .pipe(
            Effect.mapError((error) =>
              error instanceof ArtifactLimit || error instanceof ArtifactConflict ? error : fault(),
            ),
          );
      }),
    update: (id, patch) =>
      Effect.gen(function* () {
        const tags = yield* prepare(patch.prompt);
        return yield* env.store.writeLock
          .withPermit(
            db.tx(
              Effect.gen(function* () {
                const found = yield* load(id);
                const { draft, artifact: before } = found;
                if (patch.prompt !== undefined) {
                  // A grant can be revoked while the snapshot blobs are being written.
                  const access = yield* accessOf(env, caller, found);
                  if (!access?.edit || (tags !== undefined && !access.owner)) {
                    return yield* new ArtifactForbidden({ message: "Prompt access changed." });
                  }
                }
                if (
                  patch.visibility !== undefined &&
                  (!interactiveVisibilities(env).includes(patch.visibility) ||
                    (env.auth.policy.privateWorkspace(draftWorkspace(draft, env.auth)) &&
                      patch.visibility !== "private"))
                ) {
                  return yield* new ArtifactLimit({
                    message: `Visibility "${patch.visibility}" is above this server's maximum.`,
                  });
                }
                const stamp = isoFromMillis(yield* Clock.currentTimeMillis);
                const next: Doc = {
                  ...draft,
                  ...(tags === undefined ? {} : { tags }),
                  ...(patch.title === undefined ? {} : { title: cleanText(patch.title) ?? id }),
                  ...(patch.visibility === undefined ? {} : { visibility: patch.visibility }),
                  updatedAt: stamp,
                };
                yield* saveDraftRow(db, next);
                if (patch.prompt !== undefined) yield* commitPrompt(id, patch.prompt, tags);
                else if (before.type === "prompt" && patch.title !== undefined)
                  yield* reindexPrompt(db.run, id);
                if (patch.folder !== undefined) {
                  yield* db.run("UPDATE drafts SET folder = ? WHERE draft_id = ?", [
                    patch.folder,
                    id,
                  ]);
                }
                const { artifact } = yield* load(id);
                if (patch.prompt === undefined) {
                  yield* indexArtifactNames(db, id, artifact.title, artifact.head);
                }
                yield* appendEvent(db, {
                  draftId: id,
                  kind: "meta",
                  path: null,
                  actor: caller.identity.accountId,
                  payload: headPayload(artifact.head, artifact.title),
                  nowMs: yield* Clock.currentTimeMillis,
                });
                return artifact;
              }),
            ),
          )
          .pipe(
            Effect.mapError((error) =>
              error instanceof ArtifactLimit ||
              error instanceof ArtifactConflict ||
              error instanceof ArtifactForbidden
                ? error
                : fault(),
            ),
          );
      }),
    remove: (id) =>
      Effect.gen(function* () {
        const { artifact, draft } = yield* load(id);
        // The artifact is gone once the purge ends, so the event carries what a viewer's access
        // is judged against: the draft and its grants.
        const grants = yield* Effect.mapError(grantsOf(env, id), fault);
        yield* Effect.mapError(
          env.store.purgeDraft(env.limits, artifact.owner, artifact.id),
          fault,
        );
        yield* Effect.mapError(
          appendEvent(db, {
            draftId: id,
            kind: "delete",
            path: null,
            actor: caller.identity.accountId,
            payload: deletePayload(artifact.head, artifact.title, { draft, grants }),
            nowMs: yield* Clock.currentTimeMillis,
          }),
          fault,
        );
      }),
  };
};

// --- Host --------------------------------------------------------------------------------------

const principalOf = (caller: HostCaller) =>
  caller.passive === true ? "" : caller.identity.accountId;

const visibleById = Effect.fnUntraced(function* (env: HostEnv, caller: HostCaller, id: string) {
  if (!reaches(caller, id)) return undefined;
  const found = yield* findArtifact(env, id);
  return found?.artifact.id === id ? yield* accessOf(env, caller, found) : undefined;
});

const PROMPT_BATCH_SIZE = 64;

/** Advance on the last candidate even when the caller cannot see anything in a batch. */
const visiblePrompts =
  (env: HostEnv, caller: HostCaller): HostService["visiblePrompts"] =>
  (after, match) => {
    // Only the owner can match a private tag. Match all terms against the same search row.
    const search =
      match === undefined
        ? ""
        : `JOIN artifact_search s ON s.draft_id = d.draft_id AND artifact_search MATCH ?
           AND s.path = CASE WHEN d.account_id = ? THEN 'prompt' ELSE 'prompt#shared' END`;
    const args = match === undefined ? [] : [match, principalOf(caller)];
    return Stream.paginate(after, (cursor) =>
      Effect.gen(function* () {
        const rows = yield* env.store.db.all<{ readonly draft_id: string }>(
          `SELECT d.draft_id FROM drafts d ${search}
           WHERE d.artifact_type = 'prompt' AND d.deleted_at IS NULL AND d.trashed_at IS NULL
             AND d.draft_id > ? ORDER BY d.draft_id LIMIT ?`,
          [...args, cursor, PROMPT_BATCH_SIZE],
        );
        const next =
          rows.length === PROMPT_BATCH_SIZE
            ? Option.fromUndefinedOr(rows.at(-1)?.draft_id)
            : Option.none<string>();
        return [rows, next] as const;
      }),
    ).pipe(
      Stream.mapEffect((row) => visibleById(env, caller, row.draft_id)),
      Stream.filter(Predicate.isNotUndefined),
      Stream.mapError(fault),
    );
  };

/** The ports for one caller. */
export const hostFor = (env: HostEnv, caller: HostCaller): HostService => ({
  sql: sqlOf(env.store.db),
  files: filesOf(env),
  registry: registryOf(env, caller),
  caller: {
    principal: principalOf(caller),
    thread: caller.thread,
    scope: caller.scope,
  },
  kdf: env.kdf,
  visiblePrompts: visiblePrompts(env, caller),
  access: (ref) =>
    Effect.mapError(
      Effect.gen(function* () {
        const found = yield* findArtifact(env, ref);
        // A turn token never sees another artifact: not as a ref, not as a `copy` source.
        return found === undefined || !reaches(caller, found.artifact.id)
          ? undefined
          : yield* accessOf(env, caller, found);
      }),
      fault,
    ),
  visible: Effect.mapError(
    Effect.gen(function* () {
      const rows = yield* env.store.db.all<{ readonly draft_id: string }>(
        "SELECT draft_id FROM drafts WHERE artifact_type IS NOT NULL AND deleted_at IS NULL" +
          " AND trashed_at IS NULL ORDER BY rowid LIMIT 5000",
      );
      const seen: Array<Access> = [];
      for (const row of rows) {
        const access = yield* visibleById(env, caller, row.draft_id);
        if (access !== undefined) {
          seen.push(access);
        }
      }
      return seen;
    }),
    fault,
  ),
});

/**
 * Every cartridge call needs a signed-in caller. An anonymous caller reads as unauthenticated;
 * a caller from another account is never given a turn token's thread.
 */
const authorizeFor = (env: HostEnv, caller: HostCaller | undefined) =>
  Layer.succeed(
    Authorize,
    Authorize.of({
      authorize: ({ capabilityName, input }) => {
        if (caller === undefined || caller.identity.accountId === "anonymous") {
          return Effect.fail(AuthorizationDenied.refusal(capabilityName, "unauthenticated"));
        }
        // A turn token is decided first: the allow-list and a bound draft, nothing else.
        if (caller.scope === "turn") {
          return TURN_ALLOWED_TOOLS.has(capabilityName) && caller.boundDraftId !== undefined
            ? Effect.void
            : Effect.fail(AuthorizationDenied.refusal(capabilityName, "forbidden"));
        }
        // Creating an artifact is publishing: it needs the same right as an upload.
        const creates =
          capabilityName === "artifact_create" ||
          (capabilityName === "upsert_prompt" && asDoc(input)?.["draftId"] === undefined);
        return creates && !canPublish(caller.identity, env.auth)
          ? Effect.fail(AuthorizationDenied.refusal(capabilityName, "forbidden"))
          : Effect.void;
      },
    }),
  );

/** The layers a cartridge capability needs for one request. */
export const cartridgeLayer = (
  env: HostEnv,
  caller: HostCaller | undefined,
  dispatch?: DispatchEnv,
) =>
  Layer.mergeAll(
    dispatch === undefined ? Layer.empty : Layer.succeed(DraftDispatch, dispatch),
    authorizeFor(env, caller),
    caller === undefined
      ? Layer.empty
      : Layer.succeed(ArtifactHost, ArtifactHost.of(hostFor(env, caller))),
  );

// --- Destroy -----------------------------------------------------------------------------------

/** The tables and columns a cartridge purge may touch. Nothing else is deletable here. */
const PURGE_TARGETS: Readonly<Record<string, ReadonlyArray<string>>> = {
  artifact_docs: ["draft_id", "path"],
  artifact_state: ["draft_id"],
  artifact_search: ["draft_id", "path"],
  artifact_events: ["draft_id"],
  artifact_meta: ["key"],
  agent_machines: ["account_id"],
  draft_assets: ["rel_path"],
};

/* oxlint-disable executor/no-effect-escape-hatch -- `RowPurge` is infallible by contract: a failed purge inside the destroy transaction is a defect that must roll the transaction back */
const purgeFor = (db: Db): RowPurge => {
  const allowed = (table: string, column: string): boolean =>
    PURGE_TARGETS[table]?.includes(column) === true;
  const run = (text: string, params: ReadonlyArray<string>) =>
    Effect.map(Effect.orDie(db.run(text, params)), (result) => result.changes);
  const sensitiveSha = (
    table: string,
    column: string,
    where: string,
    params: ReadonlyArray<string>,
  ) =>
    table === "draft_assets"
      ? Effect.gen(function* () {
          const rows = yield* Effect.orDie(
            db.all<{ readonly sha256: string }>(
              `SELECT DISTINCT sha256 FROM draft_assets WHERE ${column} ${where}`,
              params,
            ),
          );
          return rows.map((row) => row.sha256);
        })
      : Effect.succeed<ReadonlyArray<string>>([]);
  // Documents a purge removes were counted in `artifact_state`: find their drafts first, then
  // recount those drafts from what is left, so the quota and the listing stay true.
  const draftsOf = (table: string, column: string, where: string, params: ReadonlyArray<string>) =>
    table === "artifact_docs" && column === "path"
      ? Effect.gen(function* () {
          const rows = yield* Effect.orDie(
            db.all<{ readonly draft_id: string }>(
              `SELECT DISTINCT draft_id FROM artifact_docs WHERE ${column} ${where}`,
              params,
            ),
          );
          return rows.map((row) => row.draft_id);
        })
      : Effect.succeed<ReadonlyArray<string>>([]);
  const recount = (draftId: string) =>
    Effect.orDie(
      db.run(
        `UPDATE artifact_state SET
           doc_seq = doc_seq + 1,
           doc_count = (SELECT COUNT(*) FROM artifact_docs WHERE draft_id = artifact_state.draft_id),
           doc_bytes = (SELECT COALESCE(SUM(size_bytes), 0) FROM artifact_docs
                        WHERE draft_id = artifact_state.draft_id)
         WHERE draft_id = ?`,
        [draftId],
      ),
    );
  const withRefresh = (
    table: string,
    column: string,
    where: string,
    params: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      const shas = yield* sensitiveSha(table, column, where, params);
      const drafts = yield* draftsOf(table, column, where, params);
      const removed = yield* run(`DELETE FROM ${table} WHERE ${column} ${where}`, params);
      yield* Effect.forEach(shas, (sha256) => Effect.orDie(refreshRefCount(db, sha256)), {
        discard: true,
      });
      yield* Effect.forEach(drafts, recount, { discard: true });
      return removed;
    });
  const like = (prefix: string): string =>
    `${prefix.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
  return {
    deleteWhere: (table, column, value) =>
      allowed(table, column)
        ? withRefresh(table, column, "= ?", [value])
        : Effect.die(`A cartridge may not purge ${table}.${column}.`),
    deleteByPrefix: (table, column, prefix) =>
      allowed(table, column)
        ? prefix === ""
          ? withRefresh(table, column, "IS NOT NULL", [])
          : withRefresh(table, column, "LIKE ? ESCAPE '\\'", [like(prefix)])
        : Effect.die(`A cartridge may not purge ${table}.${column}.`),
  };
};
/* oxlint-enable executor/no-effect-escape-hatch */

/** Destroy a cartridge: delete its rows (never a table). Does nothing unless it is `destroyed`. */
export const destroyCartridgeOf = <Failure, Requirements>(
  env: HostEnv,
  cartridge: CartridgeSpec<Failure, Requirements>,
) =>
  Effect.mapError(
    env.store.db.tx(destroyCartridge(cartridge, purgeFor(env.store.db))),
    (): ArtifactFault => fault(),
  );

export const destroyArtifactCartridge = (env: HostEnv, disposition: Disposition) =>
  destroyCartridgeOf(env, artifactCartridge(disposition));

/** Destroy the realtime cartridge: delete its event, meta and machine rows. Never a table. */
export const destroyEventsCartridge = (env: HostEnv, disposition: Disposition) =>
  destroyCartridgeOf(env, eventsCartridge(disposition));

/**
 * The static-export cartridge owns no table and no row: it offers one CLI-only capability, so its
 * destroy hook has nothing to purge. The host still runs it in a transaction, like the artifact one.
 */
export const destroyStaticExportCartridge = (env: HostEnv, disposition: Disposition) =>
  Effect.mapError(
    env.store.db.tx(destroyCartridge(exportStaticCartridge(disposition), purgeFor(env.store.db))),
    (): ArtifactFault => fault(),
  );

// --- Running and refusing ----------------------------------------------------------------------

/** After a call succeeds, the hub fans out what the call logged. Its failure never fails the call. */
const afterCommit = <A, E>(env: HostEnv, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  env.notify === undefined ? effect : Effect.tap(effect, () => env.notify ?? Effect.void);

/** Run one capability for one caller. The input is already decoded against the contract. */
export const runCapability = (
  env: HostEnv,
  caller: HostCaller | undefined,
  capability: AnyCapability,
  input: AnyContract["input"]["Type"],
) =>
  afterCommit(
    env,
    Effect.provide(capability.handler(input), cartridgeLayer(env, caller)) as Effect.Effect<
      unknown,
      unknown
    >,
  );

/**
 * The only cartridge tools a draft-bound turn token may call. Listing, search, trash, delete,
 * share and key tools are not here, so a turn can never reach beyond its own artifact.
 */
export const TURN_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "artifact_get",
  "artifact_versions",
  "artifact_read_file",
  "artifact_commit",
  "artifact_doc_get",
  "artifact_doc_list",
  "artifact_doc_put",
  "artifact_doc_patch",
  "comment_list",
  "comment_reply",
  "comment_resolve",
  "chat_get",
  "chat_reply",
]);

/** Run one MCP tool spec for one caller. Authorize and the host ports come from this layer. */
export const executeMcpTool = (
  env: HostEnv,
  caller: HostCaller | undefined,
  spec: McpToolSpec,
  args: unknown,
  dispatch?: DispatchEnv,
) =>
  afterCommit(
    env,
    Effect.provide(spec.execute(args), cartridgeLayer(env, caller, dispatch)) as Effect.Effect<
      unknown,
      unknown
    >,
  );

/** Native prompt methods use the same identity and host as the corresponding read tools. */
export const executeNativePrompts = Effect.fn("mcp.prompts")(function* (
  env: HostEnv,
  caller: HostCaller,
  method: "prompts/list" | "prompts/get",
  params: unknown,
) {
  if (caller.scope === "turn" || caller.identity.accountId === "anonymous") {
    return yield* AuthorizationDenied.refusal(method, "forbidden");
  }
  return yield* Effect.provideService(
    nativePrompts(method, params),
    ArtifactHost,
    hostFor(env, caller),
  );
});

/** The MCP tool specs of these capabilities. */
export const mcpToolSpecs = (
  capabilities: ReadonlyArray<AnyCapability> = [...draftCapabilities, ...servedCapabilities()],
): ReadonlyArray<McpToolSpec> => toMcpTools(capabilities);

/** A failure as an HTTP status and JSON body. */
export interface FailureReply {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

const refusal = (status: number, error: string, extra: Readonly<Record<string, unknown>> = {}) => ({
  status,
  body: { ok: false, error, ...extra },
});

const DENIED_STATUS = { unauthenticated: 401, forbidden: 403, "unknown-fail-closed": 403 } as const;

const isInvalidInput = Schema.is(InvalidInput);
const isDenied = Schema.is(AuthorizationDenied);
const isNotFound = Schema.is(ArtifactNotFound);
const isForbidden = Schema.is(ArtifactForbidden);
const isConflict = Schema.is(ArtifactConflict);
const isLimit = Schema.is(ArtifactLimit);

/** The reply for a capability failure. Anything unknown is a 500 with no detail. */
export const failureReply = (error: unknown): FailureReply => {
  if (isInvalidInput(error)) {
    return refusal(400, messageOf(error));
  }
  if (isDenied(error)) {
    return refusal(DENIED_STATUS[error.verdict], error.reason);
  }
  if (isNotFound(error)) {
    return refusal(404, messageOf(error));
  }
  if (isForbidden(error)) {
    return refusal(403, messageOf(error));
  }
  if (isConflict(error)) {
    return refusal(409, "conflict", {
      message: messageOf(error),
      ...(error.head === undefined ? {} : { head: error.head }),
      ...(error.base === undefined ? {} : { base: error.base }),
      ...(error.rev === undefined ? {} : { rev: error.rev }),
    });
  }
  if (isLimit(error)) {
    return refusal(422, messageOf(error));
  }
  return refusal(500, "Internal error.");
};

/** Files an `artifact_read_file` result as bytes. */
export const fileBytes = (encoding: "utf8" | "base64", content: string): Uint8Array =>
  encoding === "base64"
    ? new Uint8Array(Buffer.from(content, "base64"))
    : new TextEncoder().encode(content);
