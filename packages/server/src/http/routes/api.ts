/**
 * The JSON management API: `/api/me`, `/api/audit`, drafts, sharing, API keys and the CLI device
 * login. Port of `management_api`, the draft-edit helpers and `device_api` in
 * `tailplan_server.py`.
 *
 * Python raises `AccessDenied`, `PolicyLimit`, `ValueError` and `KeyError`, and the dispatcher maps
 * them to 403, 422, 400 and 404. Here a route fails with the matching store error, and `app.ts`
 * maps it the same way.
 */
import { Schemas } from "@pressbed/core";
import { Clock, Effect } from "effect";
import { InvalidInput, PermissionDenied } from "../../store/errors.ts";
import type { StoreError } from "../../store/errors.ts";
import { LIMITS } from "../../store/limiters.ts";
import { canPublish, publishWorkspaces } from "../../store/rbac.ts";
import type { Identity } from "../../store/rbac.ts";
import { asString, truthy } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { readControlBody } from "../body.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { json, jsonError, pageWindow, queryValues, rateLimited, unauthorized } from "../reply.ts";
import { DEVICE_CODE_TTL, DEVICE_POLL_INTERVAL, DRAFT_REF_RE } from "../security.ts";
import { apiIdentity, asIdentity, auditEvent, maintenanceAccess, withRoles } from "../session.ts";
import { adminApi, isAdminRoute } from "./admin.ts";
import { fileApi, limitsOf } from "./files.ts";
import { ingestApi, isIngestRoute, reindexRoute } from "./ingest.ts";
import { publicDraft } from "../../store/drafts.ts";
import {
  createPublicShare,
  listPublicShares,
  publicShareJob,
  revokeDraftShares,
  revokePublicShare,
} from "./public-shares.ts";
import {
  changeSharing,
  sharedDraftCount,
  sharedDrafts,
  sharingPayload,
  sharingTarget,
} from "./sharing.ts";

const { INSTANCE_ROLES } = Schemas;

const REF = DRAFT_REF_RE.source.slice(1, -1);
const SHARING_RE = new RegExp(`^/api/drafts/(${REF})/sharing(/grants)?$`);
const KEY_REVOKE_RE = /^\/api\/api-keys\/([a-z0-9]{6,32})\/revoke$/;
const PUBLIC_SHARES_RE = new RegExp(
  `^/api/drafts/(${REF})/public-shares(?:/jobs/([A-Za-z0-9_-]{16,32})|/([A-Za-z0-9_-]{22}))?$`,
);
const DRAFT_RE = new RegExp(
  `^/api/drafts/(${REF})(?:/(versions|disable|enable|favorite|trash|restore|purge|reindex))?$`,
);
const DASHBOARD_QUERY_KEYS = ["view", "q", "sort", "dir", "tag", "archived", "group", "repo"];
/** Drafts per page of `GET /api/drafts` with a dashboard query, and the most one page may hold. */
const API_PAGE = 100;
const MAX_API_PAGE = 500;
/** The most drafts the bare list returns. */
const LIST_PAGE = 200;
const DEVICE_SOURCE_LIMIT = 4096;

const notFound = (): Reply => jsonError(404, "Not found.");

/** Python `int(text)`: a sign, digits and single underscores between digits. */
const pyInt = (text: string): Effect.Effect<number, InvalidInput> => {
  const trimmed = text.trim();
  return /^[+-]?\d+(?:_\d+)*$/.test(trimmed)
    ? Effect.succeed(Number.parseInt(trimmed.replaceAll("_", ""), 10))
    : Effect.fail(
        new InvalidInput({ message: `invalid literal for int() with base 10: '${text}'` }),
      );
};

const isTextList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

// --- Draft edits -------------------------------------------------------------------------------

export interface TagEdit {
  readonly tags: ReadonlyArray<string> | null;
  readonly add: ReadonlyArray<string> | null;
  readonly remove: ReadonlyArray<string> | null;
}

/** `_form_tag_edit`: read the tags, add_tag and remove_tag fields of a dashboard tag action. */
export const formTagEdit = (payload: Doc): Effect.Effect<TagEdit, InvalidInput> =>
  Effect.gen(function* () {
    let tags: ReadonlyArray<string> | null = null;
    if (Object.hasOwn(payload, "tags")) {
      const raw = payload["tags"];
      const value =
        typeof raw === "string" ? raw.split(/[\s,]+/).filter((part) => part !== "") : raw;
      if (!isTextList(value)) {
        return yield* new InvalidInput({ message: "tags must be a list of text." });
      }
      tags = value;
    }
    for (const key of ["add_tag", "remove_tag"]) {
      const value = payload[key];
      if (value !== undefined && value !== null && typeof value !== "string") {
        return yield* new InvalidInput({ message: `${key} must be text.` });
      }
    }
    const addTag = payload["add_tag"];
    const removeTag = payload["remove_tag"];
    const add = truthy(addTag) && typeof addTag === "string" ? [addTag] : null;
    const remove = truthy(removeTag) && typeof removeTag === "string" ? [removeTag] : null;
    if (tags === null && add === null && remove === null) {
      return yield* new InvalidInput({ message: "Send tags, add_tag, or remove_tag." });
    }
    return { tags, add, remove };
  });

export interface DraftEdit {
  readonly tags?: ReadonlyArray<string> | null | undefined;
  readonly add?: ReadonlyArray<string> | null | undefined;
  readonly remove?: ReadonlyArray<string> | null | undefined;
  readonly archived?: boolean | null | undefined;
  readonly favorite?: boolean | null | undefined;
}

/**
 * `_apply_draft_edit`: one atomic draft edit, then its audit events. Returns the public draft.
 * The audit log keeps the action and tags. It never keeps draft content.
 */
export const applyDraftEdit = (
  ctx: Ctx,
  identity: Identity,
  ref: string,
  edit: DraftEdit,
): Effect.Effect<Doc, StoreError> =>
  Effect.gen(function* () {
    const draft = yield* ctx.shared.store.patchDraft(String(identity.accountId), ref, ctx.baseUrl, {
      tags: edit.tags,
      addTags: edit.add,
      removeTags: edit.remove,
      archived: edit.archived,
      favorite: edit.favorite,
    });
    const draftId = asString(draft["draftId"]) ?? "";
    if (edit.archived !== undefined && edit.archived !== null) {
      yield* auditEvent(
        ctx,
        edit.archived ? "draft.archive" : "draft.unarchive",
        identity as Doc,
        "draft",
        draftId,
      );
    }
    const tagged =
      (edit.tags !== undefined && edit.tags !== null) || truthy(edit.add) || truthy(edit.remove);
    if (tagged) {
      yield* auditEvent(ctx, "draft.tag", identity as Doc, "draft", draftId, {
        detail: { tags: draft["tags"] },
      });
    }
    return draft;
  });

/** `draft_edit`: a dashboard row action on one owned draft. Returns the public draft. */
export const draftEdit = (
  ctx: Ctx,
  identity: Identity,
  ref: string,
  payload: Doc,
  actions: ReadonlyArray<string>,
): Effect.Effect<Doc, StoreError> =>
  Effect.gen(function* () {
    let edit: DraftEdit = {};
    for (const action of actions) {
      if (action === "favorite" || action === "unfavorite") {
        edit = { ...edit, favorite: action === "favorite" };
      } else if (action === "archive" || action === "unarchive") {
        edit = { ...edit, archived: action === "archive" };
      } else if (action === "tags") {
        edit = { ...edit, ...(yield* formTagEdit(payload)) };
      }
    }
    return yield* applyDraftEdit(ctx, identity, ref, edit);
  });

/** `patch_draft`: PATCH `/api/drafts/<ref>` with tags, addTags, removeTags, archived, favorite. */
export const patchDraft = (
  ctx: Ctx,
  identity: Identity,
  ref: string,
  payload: Doc,
): Effect.Effect<Doc, StoreError> =>
  Effect.gen(function* () {
    if (
      !["tags", "addTags", "removeTags", "archived", "favorite"].some((key) =>
        Object.hasOwn(payload, key),
      )
    ) {
      return yield* new InvalidInput({
        message: "Send tags, addTags, removeTags, archived, or favorite.",
      });
    }
    for (const key of ["archived", "favorite"]) {
      if (Object.hasOwn(payload, key) && typeof payload[key] !== "boolean") {
        return yield* new InvalidInput({ message: `${key} must be true or false.` });
      }
    }
    for (const key of ["tags", "addTags", "removeTags"]) {
      if (Object.hasOwn(payload, key) && !isTextList(payload[key])) {
        return yield* new InvalidInput({ message: `${key} must be a list of text.` });
      }
    }
    const list = (key: string): ReadonlyArray<string> | null => {
      const value = payload[key];
      return isTextList(value) ? value : null;
    };
    const flag = (key: string): boolean | null => {
      const value = payload[key];
      return typeof value === "boolean" ? value : null;
    };
    const draft = yield* applyDraftEdit(ctx, identity, ref, {
      tags: list("tags"),
      add: list("addTags"),
      remove: list("removeTags"),
      archived: flag("archived"),
      favorite: flag("favorite"),
    });
    return { ok: true, draft };
  });

// --- Device login ------------------------------------------------------------------------------

/** The source IP of each device code. `Shared.deviceSources` keeps only the expiry. */
const deviceIps = new WeakMap<Map<string, number>, Map<string, string>>();

const ipsOf = (sources: Map<string, number>): Map<string, string> => {
  const found = deviceIps.get(sources);
  if (found !== undefined) {
    return found;
  }
  const created = new Map<string, string>();
  deviceIps.set(sources, created);
  return created;
};

const monotonicSeconds = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1e9);

/** `remember_device_source`: keep the source IP of a new device code for the approval page. */
export const rememberDeviceSource = (ctx: Ctx, userCode: string): Effect.Effect<void> =>
  Effect.map(monotonicSeconds, (now) => {
    const sources = ctx.shared.deviceSources;
    const ips = ipsOf(sources);
    sources.set(userCode, now + DEVICE_CODE_TTL);
    ips.set(userCode, ctx.sourceIp);
    while (sources.size > DEVICE_SOURCE_LIMIT) {
      const oldest = sources.keys().next();
      if (oldest.done === true) {
        break;
      }
      sources.delete(oldest.value);
    }
    if (ips.size > sources.size) {
      for (const key of ips.keys()) {
        if (!sources.has(key)) {
          ips.delete(key);
        }
      }
    }
  });

/** `device_source`: the source IP of a live device code, or `undefined`. */
export const deviceSource = (
  ctx: Ctx,
  userCode: string | null | undefined,
): Effect.Effect<string | undefined> =>
  Effect.map(monotonicSeconds, (now) => {
    if (userCode === null || userCode === undefined || userCode === "") {
      return undefined;
    }
    const expiry = ctx.shared.deviceSources.get(userCode);
    return expiry === undefined || expiry < now
      ? undefined
      : ipsOf(ctx.shared.deviceSources).get(userCode);
  });

/** `device_api`: start or poll a CLI device login. These calls need no credentials. */
export const deviceApi = (ctx: Ctx, path: string): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store, rateLimiter, missLimiter } = ctx.shared;
    const start = path.endsWith("/start");
    const wait = yield* rateLimiter.allow(
      (start ? "device-start:" : "device-poll:") + ctx.sourceIp,
      start ? LIMITS.deviceStart : LIMITS.devicePoll,
    );
    if (wait > 0) {
      return rateLimited(wait);
    }
    const missKey = `device-miss:${ctx.sourceIp}`;
    if (!start) {
      const missWait = yield* missLimiter.wait(missKey, LIMITS.deviceMiss);
      if (missWait > 0) {
        return jsonError(429, "Too many unknown device codes. Try again later.", [
          ["Retry-After", String(missWait)],
        ]);
      }
    }
    const payload = yield* readControlBody(ctx);
    const clientName = asString(payload["clientName"]);
    if (start) {
      const started = yield* store.startDeviceLogin(clientName);
      const userCode = String(started["userCode"]);
      yield* rememberDeviceSource(ctx, userCode);
      const uri = `${ctx.baseUrl.replace(/\/+$/, "")}/cli/activate`;
      return json(200, {
        ok: true,
        ...started,
        verificationUri: uri,
        verificationUriComplete: `${uri}?code=${userCode}`,
        interval: DEVICE_POLL_INTERVAL,
      });
    }
    const result = yield* store.pollDeviceLogin(payload["deviceCode"], payload["clientName"]);
    const status = result["status"];
    if (status === "expired") {
      yield* missLimiter.record(missKey, LIMITS.deviceMiss);
    }
    if (status === "approved") {
      const accountId = String(result["accountId"]);
      const account = (yield* store.account(accountId)) ?? { accountId };
      const identity = yield* withRoles(ctx, account);
      if (identity === undefined) {
        yield* store.revokeKey(accountId, String(result["keyId"]));
        return unauthorized();
      }
      yield* auditEvent(ctx, "key.create", identity, "api_key", String(result["keyId"]), {
        detail: { method: "device" },
      });
      return json(200, {
        ok: true,
        status: "approved",
        apiKey: result["apiKey"],
        keyId: result["keyId"],
        expiresAt: result["expiresAt"] ?? null,
      });
    }
    if (status === "pending") {
      return json(200, { ok: false, status: "pending", interval: DEVICE_POLL_INTERVAL });
    }
    if (status === "denied") {
      return json(403, { ok: false, status: "denied", error: "The device login was denied." });
    }
    return json(410, { ok: false, status: "expired", error: "The device code expired." });
  });

/** `GET /api/drafts`: the bare list, or one page of a dashboard query. */
const listDraftsApi = (
  ctx: Ctx,
  identity: Parameters<typeof sharedDrafts>[1],
  accountId: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const query = queryValues(ctx.query);
    const paged = ["limit", "offset", "page"].some((key) => Object.hasOwn(query, key));
    if (!paged && !DASHBOARD_QUERY_KEYS.some((key) => Object.hasOwn(query, key))) {
      const drafts = yield* store.listDrafts(accountId, ctx.baseUrl, false, { limit: LIST_PAGE });
      const live = yield* store.db.get<{ readonly n: number | bigint }>(
        "SELECT COUNT(*) AS n FROM drafts WHERE COALESCE(account_id, 'local') = ?" +
          " AND deleted_at IS NULL AND trashed_at IS NULL AND archived_at IS NULL",
        [accountId],
      );
      const total = Number(live?.n ?? drafts.length);
      return json(200, {
        ok: true,
        drafts,
        total,
        offset: 0,
        limit: LIST_PAGE,
        hasMore: drafts.length < total,
      });
    }
    const archived = (query["archived"] ?? "").toLowerCase();
    const view = query["view"] || (["1", "true", "yes"].includes(archived) ? "all" : "active");
    // The shared list is read only for the shared view. Other views need just its count.
    const shared =
      view === "shared"
        ? { sharedDrafts: yield* sharedDrafts(ctx, identity) }
        : { sharedCount: yield* sharedDraftCount(ctx, identity) };
    const result = yield* store.queryDashboard(config.auth, accountId, ctx.baseUrl, {
      view,
      q: query["q"] ?? "",
      sort: query["sort"] ?? "",
      direction: query["dir"] ?? "",
      group: query["group"] ?? "time",
      tag: query["tag"] ?? "",
      repo: query["repo"] ?? "",
      ...pageWindow(query, API_PAGE, MAX_API_PAGE),
      ...shared,
    });
    const { favorites: _favorites, ...rest } = result;
    return json(200, { ok: true, ...rest });
  });

// --- The API -----------------------------------------------------------------------------------

/** `management_api`: one `/api/...` request of a signed-in caller. */
export const managementApi = (
  ctx: Ctx,
  method: string,
  path: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    if (method === "POST" && (path === "/api/auth/cli/start" || path === "/api/auth/cli/poll")) {
      return yield* deviceApi(ctx, path);
    }
    if (isIngestRoute(path)) {
      return yield* ingestApi(ctx, method, path);
    }
    const { store, config, rateLimiter } = ctx.shared;
    const auth = config.auth;
    const who = yield* withRoles(ctx, yield* apiIdentity(ctx));
    const identity = asIdentity(who);
    if (who === undefined || identity === null) {
      return unauthorized();
    }
    if (isAdminRoute(path)) {
      return yield* adminApi(ctx, method, path, who);
    }
    const accountId = String(who["accountId"]);
    const filed = yield* fileApi(ctx, method, path, who);
    if (filed !== undefined) {
      return filed;
    }
    const sharing = SHARING_RE.exec(path);
    if (method === "GET" && path === "/api/me") {
      const field = (key: string): unknown => who[key] ?? null;
      return json(200, {
        ok: true,
        accountId: field("accountId"),
        accountName: field("accountName"),
        apiKeyId: field("apiKeyId"),
        apiKeyName: field("apiKeyName"),
        instanceRole: field("instanceRole"),
        workspaces: field("workspaces"),
        defaultWorkspace: field("defaultWorkspace"),
        email: field("email"),
        canPublish: canPublish(identity, auth),
        publishWorkspaces: publishWorkspaces(identity, auth),
        scope: "tailnet",
      });
    }
    if (method === "GET" && path === "/api/audit") {
      const role = who["instanceRole"];
      if (
        typeof role !== "string" ||
        !(INSTANCE_ROLES as ReadonlyArray<string>).includes(role) ||
        !maintenanceAccess(ctx, who)
      ) {
        return yield* new PermissionDenied({ message: "Admin or auditor role required." });
      }
      const query = queryValues(ctx.query);
      const limit = Math.min(Math.max(yield* pyInt(query["limit"] ?? "100"), 1), 500);
      const before = truthy(query["before"]) ? yield* pyInt(query["before"] ?? "") : null;
      const event = truthy(query["event"]) ? (query["event"] ?? "") : null;
      return json(200, { ok: true, events: yield* store.listAudit({ limit, before, event }) });
    }
    if (sharing !== null) {
      const ref = sharing[1] ?? "";
      const grants = sharing[2] !== undefined;
      if (method === "GET" && !grants) {
        const [draft, role] = yield* sharingTarget(ctx, identity, ref);
        return json(200, yield* sharingPayload(ctx, draft, identity, role));
      }
      if (method === "POST") {
        const payload = yield* readControlBody(ctx);
        return json(
          200,
          yield* changeSharing(ctx, identity, ref, grants ? "grant" : "update", payload),
        );
      }
      if (method === "DELETE" && grants) {
        const payload = yield* readControlBody(ctx);
        return json(200, yield* changeSharing(ctx, identity, ref, "revoke", payload));
      }
      return notFound();
    }
    const publicShares = PUBLIC_SHARES_RE.exec(path);
    if (publicShares !== null) {
      const ref = publicShares[1] ?? "";
      const jobId = publicShares[2];
      const shareId = publicShares[3];
      if (jobId !== undefined) {
        return method === "GET" ? yield* publicShareJob(ctx, who, ref, jobId) : notFound();
      }
      if (shareId !== undefined) {
        return method === "DELETE" ? yield* revokePublicShare(ctx, who, ref, shareId) : notFound();
      }
      if (method === "GET") {
        return yield* listPublicShares(ctx, who, ref);
      }
      if (method === "POST") {
        return yield* createPublicShare(ctx, who, ref, yield* readControlBody(ctx));
      }
      return notFound();
    }
    if (method === "GET" && path === "/api/drafts") {
      return yield* listDraftsApi(ctx, identity, accountId);
    }
    if (method === "GET" && path === "/api/api-keys") {
      return json(200, { ok: true, apiKeys: yield* store.listKeys(accountId) });
    }
    if (method === "POST" && path === "/api/api-keys") {
      if (truthy(who["apiKeyExpiresAt"])) {
        return jsonError(403, "Expiring CLI keys cannot create new API keys.");
      }
      const wait = yield* rateLimiter.allow(
        `keys:${accountId}`,
        LIMITS.keysPerHour,
        LIMITS.keysWindow,
      );
      if (wait > 0) {
        return rateLimited(wait);
      }
      const payload = yield* readControlBody(ctx);
      const scope = payload["scope"];
      if (scope !== undefined && scope !== null && typeof scope !== "string") {
        return jsonError(400, "scope must be ro, rw, worker or node.");
      }
      if (
        scope === "worker" &&
        (!maintenanceAccess(ctx, who) ||
          (who["apiKeyId"] !== "bootstrap" && who["instanceRole"] !== "admin"))
      ) {
        return yield* new PermissionDenied({ message: "Admin role required for a worker key." });
      }
      const created = yield* store.createKey(
        accountId,
        asString(payload["name"]),
        undefined,
        scope ?? "rw",
      );
      const keyId = asString((created["apiKey"] as Doc | undefined)?.["id"]) ?? "";
      yield* auditEvent(ctx, "key.create", who, "api_key", keyId);
      return json(201, created);
    }
    const revoke = KEY_REVOKE_RE.exec(path);
    if (revoke !== null && method === "POST") {
      const keyId = revoke[1] ?? "";
      yield* store.revokeKey(accountId, keyId);
      yield* auditEvent(ctx, "key.revoke", who, "api_key", keyId);
      return json(200, { ok: true });
    }
    const draftMatch = DRAFT_RE.exec(path);
    if (draftMatch === null) {
      return notFound();
    }
    const ref = draftMatch[1] ?? "";
    const action = draftMatch[2];
    if (method === "PATCH" && action === undefined) {
      return json(200, yield* patchDraft(ctx, identity, ref, yield* readControlBody(ctx)));
    }
    if (method === "GET" && (action === undefined || action === "versions")) {
      return json(200, yield* store.draftDetail(accountId, ref, ctx.baseUrl));
    }
    if (method === "DELETE" && action === undefined) {
      const draftId = asString((yield* store.resolveDraft(ref))?.["draftId"]);
      yield* store.changeDraft(accountId, ref, "delete", null);
      yield* auditEvent(ctx, "draft.change", who, "draft", ref, { detail: { action: "delete" } });
      // A deleted draft must not stay on the internet: queue the revoke of its live links.
      yield* revokeDraftShares(ctx, draftId);
      return json(200, { ok: true });
    }
    if (
      (method === "POST" && (action === "trash" || action === "restore")) ||
      (method === "DELETE" && action === "purge")
    ) {
      const draftId = asString((yield* store.resolveDraft(ref))?.["draftId"]);
      const changed =
        action === "trash"
          ? yield* store.trashDraft(accountId, ref)
          : action === "restore"
            ? yield* store.restoreDraft(accountId, ref)
            : yield* store.purgeDraft(limitsOf(ctx), accountId, ref);
      yield* auditEvent(ctx, "draft.change", who, "draft", ref, { detail: { action } });
      // A trashed or purged draft must not stay on the internet: queue the revoke of its links.
      if (action !== "restore") {
        yield* revokeDraftShares(ctx, draftId ?? asString(changed["draftId"]));
      }
      return json(200, { ok: true, draft: publicDraft(changed, ctx.baseUrl, 1) });
    }
    if (method === "POST" && (action === "disable" || action === "enable")) {
      const payload = yield* readControlBody(ctx);
      yield* store.changeDraft(accountId, ref, action, asString(payload["reason"]) ?? null);
      yield* auditEvent(ctx, "draft.change", who, "draft", ref, { detail: { action } });
      return json(200, { ok: true });
    }
    if (method === "POST" && action === "reindex") {
      return yield* reindexRoute(ctx, who, ref);
    }
    if (method === "POST" && action === "favorite") {
      const payload = yield* readControlBody(ctx);
      const favorite = payload["favorite"];
      if (typeof favorite !== "boolean") {
        return jsonError(400, "favorite must be true or false.");
      }
      const draftId = yield* store.setFavorite(accountId, ref, favorite);
      return json(200, { ok: true, draftId, favorite });
    }
    return notFound();
  });
