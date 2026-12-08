/**
 * The management web pages: dashboard, draft detail, Connect, device approval, API keys and the
 * form actions behind them.
 *
 * Port of `management_web`, `connect_page`, `mint_connect_code` and `web_theme` in
 * `tailplan_server.py`.
 */
import { normalizeTags, normalizeUserCode } from "@pressbed/core/schemas";
import { Effect } from "effect";
import { InvalidInput } from "../../store/errors.ts";
import type { StoreError } from "../../store/errors.ts";
import { ROLE_RANK, canPublish, publishWorkspaces } from "../../store/rbac.ts";
import type { Identity } from "../../store/rbac.ts";
import { asString, tokenUrlsafe, truthy } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { connectCommands, connectSpecs } from "../../web/connect.ts";
import { rstripSlash } from "../../web/pyx.ts";
import { exactTime } from "../../ui/model.ts";
import {
  renderConnectCode,
  renderConnectRefused,
  renderKeyOnce,
  renderManagement,
} from "../../ui/document.ts";
import { pageReply } from "../../ui/reply.ts";
import {
  activateProps,
  chromeOf,
  connectProps,
  dashboardProps,
  detailProps,
  keysProps,
  themeOf,
} from "../../ui/session.ts";
import { readControlBody } from "../body.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { stop } from "../context.ts";
import { parseQs } from "../pyurl.ts";
import { json, prefixOf, redirect, unauthorized, urlScheme } from "../reply.ts";
import {
  DASHBOARD_DRAFT_RE,
  DASHBOARD_PUBLIC_SHARE_RE,
  DASHBOARD_THEMES,
  safeNextPath,
} from "../security.ts";
import {
  auditEvent,
  notFoundReply,
  relativeTarget,
  session as readSession,
  validForm,
  wantsJson,
} from "../session.ts";
import { deviceSource, draftEdit } from "./api.ts";
import { rateAllowed, signIn, signInPage, signOut, THEME_COOKIE, webTheme } from "./auth.ts";
import {
  createPublicShare,
  listPublicShares,
  publicShareJob,
  revokeDraftShares,
  revokePublicShare,
} from "./public-shares.ts";
import {
  annotateDrafts,
  changeSharing,
  dashboardRole,
  sharePage,
  sharedDrafts,
  sharingPayload,
  shareJson,
} from "./sharing.ts";

/** Codes per account per hour (`CONNECT_CODE_LIMIT`). */
const CONNECT_CODE_LIMIT = 10;

/** Version fields that an editor must not see (`COLLABORATOR_HIDDEN_VERSION_FIELDS`). */
const COLLABORATOR_HIDDEN_VERSION_FIELDS: ReadonlySet<string> = new Set([
  "apiKeyId",
  "sourceIp",
  "requestId",
  "cliVersion",
  "ciActor",
]);

const KNOWN_PATHS: ReadonlySet<string> = new Set([
  "/dashboard",
  "/dashboard/bulk",
  "/dashboard/theme",
  "/cli/auth",
  "/cli/auth/keys",
  "/cli/activate",
  "/auth/sign-in",
  "/auth/sign-out",
  "/connect",
  "/connect/code",
]);

const KEY_REVOKE_RE = /^\/cli\/auth\/keys\/([a-z0-9]{6,32})\/revoke$/;

const ROW_ACTIONS: ReadonlySet<string> = new Set([
  "favorite",
  "unfavorite",
  "archive",
  "unarchive",
  "tags",
]);

const SHARING_ACTIONS: Readonly<Record<string, string>> = {
  sharing: "update",
  "sharing/grants": "grant",
  "sharing/revoke": "revoke",
};

const identityOf = (session: Doc): Identity => session as Identity;

/** The last value of every query field. */
const lastValues = (query: string): Record<string, string> =>
  Object.fromEntries(
    Object.entries(parseQs(query)).map(([key, values]) => [key, values[values.length - 1] ?? ""]),
  );

/** `str(payload.get("next") or "").split("#")[0]`. */
const nextField = (payload: Doc): string => {
  const value = payload["next"];
  return (truthy(value) ? String(value) : "").split("#")[0] ?? "";
};

const readableOf = (session: Doc): Array<string> => {
  const workspaces = session["workspaces"];
  return typeof workspaces === "object" && workspaces !== null
    ? Object.keys(workspaces).sort()
    : [];
};

/** The page frame for a signed-in session. `canPublish` defaults to what the session allows. */
const chromeFor = (
  ctx: Ctx,
  session: Doc,
  nav: "drafts" | "connect" | "keys",
  theme: unknown,
  publisher: boolean = canPublish(identityOf(session), ctx.shared.config.auth),
) =>
  chromeOf({
    baseUrl: ctx.baseUrl,
    session,
    theme,
    nav,
    canPublish: publisher,
    workspaces: readableOf(session),
    now: Date.now(),
  });

const fail = (error: string): Effect.Effect<never, Early> => stop(json(403, { ok: false, error }));

// --- Connect -----------------------------------------------------------------------------------

/** `connect_page`: the connect page. It never holds a connect code: see `mintConnectCode`. */
export const connectPage = (ctx: Ctx, session: Doc, nonce: string): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const { auth } = ctx.shared.config;
    const identity = identityOf(session);
    const publisher = canPublish(identity, auth);
    const publishTo = publisher ? publishWorkspaces(identity, auth) : [];
    const props = connectProps(chromeFor(ctx, session, "connect", webTheme(ctx), publisher), {
      publishTo,
      readable: readableOf(session),
      commands: connectCommands(ctx.baseUrl, null, connectSpecs(), publishTo),
    });
    const rendered = yield* renderManagement(props, nonce, "Connect");
    return pageReply(200, rendered, { web: true, scriptNonce: nonce });
  });

/** `mint_connect_code`: a 10-minute connect code for a publisher. JSON or the connect page. */
export const mintConnectCode = (ctx: Ctx, session: Doc): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const identity = identityOf(session);
    if (!canPublish(identity, config.auth)) {
      if (wantsJson(ctx)) {
        return json(403, { ok: false, error: "Editor access is required to publish here." });
      }
      // Static, like the code page: this reply keeps `script-src 'none'`, so it draws no chrome
      // that needs a script (the palette, the theme toggle, the account menu, copy buttons).
      const refused = yield* renderConnectRefused(ctx.baseUrl, themeOf(webTheme(ctx)), {
        readable: readableOf(session),
      });
      return pageReply(403, refused, { web: true });
    }
    const accountId = String(session["accountId"]);
    yield* rateAllowed(ctx, `connect-code:${accountId}`, CONNECT_CODE_LIMIT, 3600);
    const minted = yield* store.createConnectCode(accountId);
    yield* auditEvent(ctx, "device.approve", session, "device_code", String(minted["userCode"]), {
      detail: { method: "device" },
    });
    const workspaces = publishWorkspaces(identity, config.auth);
    if (wantsJson(ctx)) {
      return json(200, {
        ok: true,
        code: minted["code"],
        expiresIn: minted["expiresIn"],
        expiresAt: minted["expiresAt"],
        baseUrl: rstripSlash(ctx.baseUrl),
        workspaces,
        commands: connectCommands(ctx.baseUrl, String(minted["code"]), connectSpecs(), workspaces),
      });
    }
    // The code goes into static HTML only: no page state, no script, `script-src 'none'`.
    const commands = connectCommands(
      ctx.baseUrl,
      String(minted["code"]),
      connectSpecs(),
      workspaces,
    );
    const expiresAt = typeof minted["expiresAt"] === "string" ? minted["expiresAt"] : "";
    const expiresIn = Number(minted["expiresIn"] ?? 600);
    const shown = yield* renderConnectCode(ctx.baseUrl, themeOf(webTheme(ctx)), {
      csrf: typeof session["csrf"] === "string" ? session["csrf"] : "",
      account: typeof session["accountName"] === "string" ? session["accountName"] : "",
      expiresInMinutes: Math.max(
        1,
        Math.round((Number.isFinite(expiresIn) ? expiresIn : 600) / 60),
      ),
      expiresAt,
      expiresExact: exactTime(expiresAt),
      agentCode: commands["agentCode"] ?? "",
      npxCode: commands["npxCode"] ?? "",
      uvxCode: commands["uvxCode"] ?? "",
    });
    return pageReply(200, shown, { web: true });
  });

// --- POST routes -------------------------------------------------------------------------------

const themeCookie = (ctx: Ctx, theme: string): string =>
  `${THEME_COOKIE}=${theme}; Path=${prefixOf(ctx.baseUrl)}/; Max-Age=31536000; SameSite=Lax` +
  (urlScheme(ctx.baseUrl) === "https" ? "; Secure" : "");

const postBulk = (ctx: Ctx, session: Doc, payload: Doc): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const ids = Object.hasOwn(payload, "draftIds") ? payload["draftIds"] : payload["ids"];
    if (!Array.isArray(ids)) {
      return yield* new InvalidInput({ message: "draftIds must be a list." });
    }
    const action = payload["action"];
    const tag = payload["tag"];
    const results = yield* ctx.shared.store.bulkUpdate(
      String(session["accountId"]),
      ids as Array<string>,
      typeof action === "string" ? action : "",
      tag,
    );
    const detail: Doc = { action: action ?? null, count: results.length };
    if (action === "add_tag" || action === "remove_tag") {
      // The tag is valid here, or `bulkUpdate` failed.
      detail["tag"] = normalizeTags([tag])?.[0] ?? null;
    }
    yield* auditEvent(ctx, "draft.bulk", session, null, null, { detail });
    return json(200, { ok: true, count: results.length, drafts: results });
  });

const postTheme = (ctx: Ctx, payload: Doc): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const theme = payload["theme"];
    if (typeof theme !== "string" || !(DASHBOARD_THEMES as ReadonlyArray<string>).includes(theme)) {
      return yield* new InvalidInput({ message: "theme is invalid." });
    }
    const cookie = themeCookie(ctx, theme);
    return wantsJson(ctx)
      ? json(200, { ok: true, theme }, [["Set-Cookie", cookie]])
      : redirect(ctx, safeNextPath(nextField(payload)), cookie);
  });

const postActivate = (ctx: Ctx, session: Doc, payload: Doc): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const identity = identityOf(session);
    const theme = webTheme(ctx);
    const approve = payload["decision"] === "approve";
    if (approve && payload["confirm"] !== "1") {
      // Anti-phishing: the user must say that the code matches the terminal.
      const code = normalizeUserCode(payload["code"]);
      const info = code === undefined ? undefined : yield* store.deviceLogin(code);
      const sourceIp = yield* deviceSource(ctx, code);
      const nonce = tokenUrlsafe(16);
      const rendered = yield* renderManagement(
        activateProps(chromeFor(ctx, session, "connect", theme), {
          code: code ?? "",
          info,
          sourceIp,
          workspaces: publishWorkspaces(identity, config.auth),
          isAdmin: session["instanceRole"] === "admin",
          confirmError: true,
          ...(info === undefined ? { result: "missing" as const } : {}),
        }),
        nonce,
        "Connect a CLI",
      );
      return pageReply(info !== undefined ? 400 : 404, rendered, { web: true, scriptNonce: nonce });
    }
    const rawCode = payload["code"];
    const result = yield* store.decideDeviceLogin(
      typeof rawCode === "string" ? rawCode : "",
      String(session["accountId"]),
      approve,
    );
    if (result !== undefined) {
      yield* auditEvent(
        ctx,
        approve ? "device.approve" : "device.deny",
        session,
        "device_code",
        normalizeUserCode(rawCode) ?? null,
      );
    }
    const status = result === undefined ? "missing" : String(result["status"]);
    const nonce = tokenUrlsafe(16);
    const rendered = yield* renderManagement(
      activateProps(chromeFor(ctx, session, "connect", theme), {
        code: "",
        info: undefined,
        sourceIp: undefined,
        workspaces: [],
        isAdmin: false,
        result: status === "approved" || status === "denied" ? status : "missing",
      }),
      nonce,
      "Connect a CLI",
    );
    return pageReply(result !== undefined ? 200 : 404, rendered, { web: true, scriptNonce: nonce });
  });

const postDraftAction = (
  ctx: Ctx,
  session: Doc,
  ref: string,
  action: string,
  payload: Doc,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const identity = identityOf(session);
    const accountId = String(session["accountId"]);
    // `share` is a page, not an action. A POST to it is a miss, like an unknown path.
    if (action === "public-shares") {
      return yield* createPublicShare(ctx, session, ref, payload);
    }
    const [draft, role] =
      action === "share" ? [undefined, null] : yield* dashboardRole(ctx, identity, ref);
    if (role === null) {
      return wantsJson(ctx)
        ? json(404, { ok: false, error: "Draft not found." })
        : notFoundReply(ctx);
    }
    const sharingAction = SHARING_ACTIONS[action];
    if (sharingAction !== undefined && (ROLE_RANK[role] ?? 0) >= (ROLE_RANK["editor"] ?? 0)) {
      const result = yield* changeSharing(ctx, identity, ref, sharingAction, payload);
      // The share page sends `next`, so a form post returns to it with its `?return=`.
      const nextPath = safeNextPath(nextField(payload), `/dashboard/drafts/${ref}`);
      return wantsJson(ctx) ? json(200, shareJson(result)) : redirect(ctx, nextPath);
    }
    if (role !== "owner" || sharingAction !== undefined) {
      return json(403, { ok: false, error: "Forbidden" });
    }
    if (ROW_ACTIONS.has(action)) {
      const row = yield* draftEdit(ctx, identity, ref, payload, [action]);
      const draftId = String(row["draftId"]);
      if (wantsJson(ctx)) {
        return json(200, {
          ok: true,
          draftId,
          favorite: row["favorite"],
          archived: row["archived"],
          tags: row["tags"],
        });
      }
      return redirect(ctx, `${safeNextPath(nextField(payload))}#d-${draftId}`);
    }
    const reason = payload["reason"];
    const draftId = action === "delete" ? asString(draft?.["draftId"]) : undefined;
    yield* store.changeDraft(accountId, ref, action, typeof reason === "string" ? reason : null);
    yield* auditEvent(ctx, "draft.change", session, "draft", ref, { detail: { action } });
    // A deleted draft must not stay on the internet: queue the revoke of its live links.
    yield* revokeDraftShares(ctx, draftId);
    return redirect(ctx, action === "delete" ? "/dashboard" : `/dashboard/drafts/${ref}`);
  });

const handlePost = (
  ctx: Ctx,
  session: Doc,
  path: string,
  draftMatch: RegExpExecArray | null,
  keyMatch: RegExpExecArray | null,
  publicMatch: RegExpExecArray | null,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const accountId = String(session["accountId"]);
    const body = yield* readControlBody(ctx);
    const payload: Doc = { ...body };
    const header = ctx.header("X-CSRF-Token");
    if (!("csrf" in payload) && header !== undefined && header !== "") {
      payload["csrf"] = header;
    }
    if (!validForm(ctx, payload, session)) {
      return yield* fail("Invalid form token. Reload and retry.");
    }
    if (path === "/dashboard/bulk") {
      return yield* postBulk(ctx, session, payload);
    }
    if (path === "/dashboard/theme") {
      return yield* postTheme(ctx, payload);
    }
    if (path === "/auth/sign-out") {
      return yield* signOut(ctx, session);
    }
    if (path === "/connect/code") {
      return yield* mintConnectCode(ctx, session);
    }
    if (path === "/cli/activate") {
      return yield* postActivate(ctx, session, payload);
    }
    if (path === "/cli/auth/keys") {
      yield* rateAllowed(ctx, `keys:${accountId}`, 10, 3600);
      const name = payload["name"];
      const result = yield* store.createKey(accountId, typeof name === "string" ? name : null);
      const apiKey = result["apiKey"] as Doc;
      yield* auditEvent(ctx, "key.create", session, "api_key", String(apiKey["id"]));
      // A secret page: server markup only, no state and no script.
      const shown = yield* renderKeyOnce(ctx.baseUrl, themeOf(webTheme(ctx)), {
        name: String(apiKey["name"] ?? ""),
        token: String(result["token"] ?? ""),
      });
      return pageReply(200, shown, { web: true });
    }
    if (keyMatch !== null) {
      const keyId = keyMatch[1] ?? "";
      yield* store.revokeKey(accountId, keyId);
      yield* auditEvent(ctx, "key.revoke", session, "api_key", keyId);
      return redirect(ctx, "/cli/auth");
    }
    if (publicMatch !== null && publicMatch[3] !== undefined) {
      return yield* revokePublicShare(ctx, session, publicMatch[1] ?? "", publicMatch[3]);
    }
    const action = draftMatch?.[2];
    if (draftMatch !== null && action !== undefined && action !== "") {
      return yield* postDraftAction(ctx, session, draftMatch[1] ?? "", action, payload);
    }
    return notFoundReply(ctx);
  });

// --- GET routes --------------------------------------------------------------------------------

const getDashboard = (ctx: Ctx, session: Doc, nonce: string): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const identity = identityOf(session);
    const accountId = String(session["accountId"]);
    const query = lastValues(ctx.query);
    const shared = yield* sharedDrafts(ctx, identity);
    const publisher = canPublish(identity, config.auth);
    const dashboardState = (view: string) =>
      store.queryDashboard(config.auth, accountId, ctx.baseUrl, {
        view,
        q: query["q"] ?? "",
        sort: query["sort"] ?? "",
        direction: query["dir"] ?? "",
        group: query["group"] ?? "time",
        tag: query["tag"] ?? "",
        repo: query["repo"] ?? "",
        sharedDrafts: shared,
      });
    let state = yield* dashboardState(query["view"] ?? "active");
    const counts = (state["counts"] ?? {}) as Doc;
    const owned = Number(counts["active"] ?? 0) + Number(counts["archived"] ?? 0);
    if (!publisher && !("view" in query) && owned === 0) {
      // A read-only user with no drafts of their own starts on the drafts shared with them.
      state = yield* dashboardState("shared");
    }
    state = { ...state, theme: webTheme(ctx) };
    if (query["format"] === "json" || (ctx.header("Accept") ?? "").includes("application/json")) {
      return json(200, { ok: true, ...state });
    }
    const rendered = yield* renderManagement(
      dashboardProps(chromeFor(ctx, session, "drafts", state["theme"], publisher), state),
      nonce,
      "Drafts",
    );
    return pageReply(200, rendered, { web: true, scriptNonce: nonce });
  });

const getActivate = (ctx: Ctx, session: Doc, nonce: string): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const code = parseQs(ctx.query)["code"]?.[0] ?? "";
    const info = code === "" ? undefined : yield* store.deviceLogin(code);
    const normalized = normalizeUserCode(code);
    const sourceIp = yield* deviceSource(ctx, normalized);
    const rendered = yield* renderManagement(
      activateProps(chromeFor(ctx, session, "connect", webTheme(ctx)), {
        code: normalized ?? code,
        info,
        sourceIp,
        workspaces: publishWorkspaces(identityOf(session), config.auth),
        isAdmin: session["instanceRole"] === "admin",
      }),
      nonce,
      "Connect a CLI",
    );
    return pageReply(200, rendered, { web: true, scriptNonce: nonce });
  });

const getDraftDetail = (
  ctx: Ctx,
  session: Doc,
  ref: string,
  nonce: string,
): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const identity = identityOf(session);
    const [draft, role] = yield* dashboardRole(ctx, identity, ref);
    if (draft === undefined || role === null) {
      // One 404 for a missing, deleted, disabled, or unshared draft.
      return wantsJson(ctx)
        ? json(404, { ok: false, error: "Draft not found." })
        : notFoundReply(ctx);
    }
    const draftId = String(draft["draftId"]);
    if (role === "viewer") {
      const slug = draft["slug"];
      return redirect(ctx, `/d/${truthy(slug) ? String(slug) : draftId}/share`);
    }
    const detail = yield* ctx.shared.store.draftDetailAny(draftId, ctx.baseUrl);
    const shown = detail["draft"] as Doc;
    annotateDrafts(ctx, [shown]);
    if (role !== "owner") {
      Object.assign(shown, {
        tags: [],
        archived: false,
        archivedAt: null,
        favorite: false,
        favoritedAt: null,
      });
    }
    if (role !== "owner" && role !== "admin") {
      detail["versions"] = (detail["versions"] as Array<Doc>).map((version) =>
        Object.fromEntries(
          Object.entries(version).filter(([key]) => !COLLABORATOR_HIDDEN_VERSION_FIELDS.has(key)),
        ),
      );
    }
    const sharing = yield* sharingPayload(ctx, draft, identity, role);
    const rendered = yield* renderManagement(
      detailProps(chromeFor(ctx, session, "drafts", webTheme(ctx)), detail, sharing, role),
      nonce,
      typeof shown["title"] === "string" && shown["title"] !== "" ? shown["title"] : draftId,
    );
    return pageReply(200, rendered, { web: true, scriptNonce: nonce });
  });

const handleGet = (
  ctx: Ctx,
  session: Doc,
  path: string,
  draftMatch: RegExpExecArray | null,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    // Each management page gets a new nonce, so only its own dashboard.js can run.
    const nonce = tokenUrlsafe(16);
    if (path === "/dashboard") {
      return yield* getDashboard(ctx, session, nonce);
    }
    if (path === "/connect") {
      return yield* connectPage(ctx, session, nonce);
    }
    if (path === "/cli/activate") {
      return yield* getActivate(ctx, session, nonce);
    }
    if (path === "/cli/auth") {
      const keys = yield* ctx.shared.store.listKeys(String(session["accountId"]));
      const rendered = yield* renderManagement(
        keysProps(chromeFor(ctx, session, "keys", webTheme(ctx)), keys),
        nonce,
        "API keys",
      );
      return pageReply(200, rendered, { web: true, scriptNonce: nonce });
    }
    if (draftMatch !== null && draftMatch[2] === "public-shares") {
      return yield* listPublicShares(ctx, session, draftMatch[1] ?? "");
    }
    if (draftMatch !== null && draftMatch[2] === "share") {
      return yield* sharePage(ctx, identityOf(session), draftMatch[1] ?? "", nonce);
    }
    if (draftMatch !== null && draftMatch[2] === undefined) {
      return yield* getDraftDetail(ctx, session, draftMatch[1] ?? "", nonce);
    }
    return notFoundReply(ctx);
  });

/** `management_web`: every browser page and form of the dashboard, sign-in and CLI setup. */
export const managementWeb = (
  ctx: Ctx,
  method: string,
  path: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const draftMatch = DASHBOARD_DRAFT_RE.exec(path);
    const keyMatch = KEY_REVOKE_RE.exec(path);
    const publicMatch = DASHBOARD_PUBLIC_SHARE_RE.exec(path);
    if (
      !KNOWN_PATHS.has(path) &&
      draftMatch === null &&
      keyMatch === null &&
      publicMatch === null
    ) {
      return notFoundReply(ctx);
    }
    if (method === "GET" && path === "/auth/sign-in") {
      return yield* signInPage(ctx, parseQs(ctx.query)["next"]?.[0] ?? "");
    }
    if (method === "POST" && path === "/auth/sign-in") {
      return yield* signIn(ctx);
    }
    const found = yield* readSession(ctx);
    if (found === undefined) {
      return method === "GET"
        ? yield* signInPage(ctx, relativeTarget(ctx))
        : yield* stop(unauthorized());
    }
    if (method === "POST") {
      return yield* handlePost(ctx, found, path, draftMatch, keyMatch, publicMatch);
    }
    if (method !== "GET") {
      return notFoundReply(ctx);
    }
    if (publicMatch !== null) {
      return publicMatch[2] === undefined
        ? notFoundReply(ctx)
        : yield* publicShareJob(ctx, found, publicMatch[1] ?? "", publicMatch[2]);
    }
    return yield* handleGet(ctx, found, path, draftMatch);
  });
