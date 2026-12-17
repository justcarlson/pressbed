/**
 * The management web pages: dashboard, draft detail, Connect, device approval, API keys and the
 * form actions behind them.
 *
 * Port of `management_web`, `connect_page`, `mint_connect_code` and `web_theme` in
 * `tailplan_server.py`.
 */
import { isZipFile } from "@pressbed/core/archive";
import { normalizeTags, normalizeUserCode } from "@pressbed/core/schemas";
import { Effect } from "effect";
import { InvalidInput } from "../../store/errors.ts";
import type { StoreError } from "../../store/errors.ts";
import { PREF_LAYOUTS, PREF_THEMES } from "../../store/prefs.ts";
import { canEdit, canPublish, publishWorkspaces } from "../../store/rbac.ts";
import type { Identity } from "../../store/rbac.ts";
import { draftKind } from "../../store/drafts.ts";
import type { Adjacent } from "../../store/drafts.ts";
import { asDoc, asString, tokenUrlsafe, truthy } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { connectCommands, connectSpecs } from "../../web/connect.ts";
import {
  DASHBOARD_PAGE,
  MANIFEST_PAGE,
  MAX_DASHBOARD_PAGE,
  type ViewerData,
  exactTime,
} from "../../ui/model.ts";
import { renderConnectCode, renderConnectRefused, renderKeyOnce } from "../../ui/document.ts";
import { managementReply, pageReply } from "../../ui/reply.ts";
import {
  activateProps,
  chromeOf,
  connectProps,
  dashboardProps,
  detailProps,
  keysProps,
  themeOf,
  viewerProps,
} from "../../ui/session.ts";
import { galleryPage } from "../../artifacts/gallery/page.ts";
import { artifactShellPage, renewFrameLease } from "../../artifacts/shell.ts";
import { readControlBody } from "../body.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { stop } from "../context.ts";
import { parseQs } from "@pressbed/themes/pyurl";
import {
  json,
  jsonError,
  pageWindow,
  prefixOf,
  queryValues,
  redirect,
  unauthorized,
  urlScheme,
} from "../reply.ts";
import {
  DASHBOARD_DRAFT_RE,
  DASHBOARD_PUBLIC_SHARE_RE,
  DASHBOARD_THEMES,
  parseCookies,
  safeNextPath,
} from "../security.ts";
import {
  auditEvent,
  gateDraft,
  notFoundReply,
  relativeTarget,
  session as readSession,
  validForm,
  wantsHtml,
  wantsJson,
} from "../session.ts";
import { siteLinkOf } from "../site.ts";
import { auditView } from "../viewer.ts";
import { deviceSource, draftEdit } from "./api.ts";
import {
  brandOf,
  rateAllowed,
  signIn,
  signInPage,
  signOut,
  THEME_COOKIE,
  webTheme,
} from "./auth.ts";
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
  sharedDraftCount,
  sharedDrafts,
  sharingPayload,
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
  "/dashboard/prefs",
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
    ...brandOf(ctx),
  });

const fail = (error: string): Effect.Effect<never, Early> => stop(jsonError(403, error));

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
    return yield* managementReply(props, nonce, "Connect");
  });

/** `mint_connect_code`: a 10-minute connect code for a publisher. JSON or the connect page. */
export const mintConnectCode = (ctx: Ctx, session: Doc): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const identity = identityOf(session);
    if (!canPublish(identity, config.auth)) {
      if (wantsJson(ctx)) {
        return jsonError(403, "Editor access is required to publish here.");
      }
      // Static, like the code page: this reply keeps `script-src 'none'`, so it draws no chrome
      // that needs a script (the palette, the theme toggle, the account menu, copy buttons).
      const refused = yield* renderConnectRefused(
        ctx.baseUrl,
        themeOf(webTheme(ctx)),
        { readable: readableOf(session) },
        brandOf(ctx),
      );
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
        baseUrl: ctx.baseUrl.replace(/\/+$/u, ""),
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
    const shown = yield* renderConnectCode(
      ctx.baseUrl,
      themeOf(webTheme(ctx)),
      {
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
      },
      brandOf(ctx),
    );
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

const postTheme = (ctx: Ctx, session: Doc, payload: Doc): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const theme = payload["theme"];
    if (typeof theme !== "string" || !(DASHBOARD_THEMES as ReadonlyArray<string>).includes(theme)) {
      return yield* new InvalidInput({ message: "theme is invalid." });
    }
    // The cookie keeps the sign-in page in step. The account preference follows the user.
    yield* ctx.shared.store.setPrefs(String(session["accountId"]), {
      theme: theme as (typeof PREF_THEMES)[number],
    });
    const cookie = themeCookie(ctx, theme);
    return wantsJson(ctx)
      ? json(200, { ok: true, theme }, [["Set-Cookie", cookie]])
      : redirect(ctx, safeNextPath(nextField(payload)), cookie);
  });

/** `POST /dashboard/prefs`: save the theme and the dashboard layout of this account. */
const postPrefs = (ctx: Ctx, session: Doc, payload: Doc): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const theme = payload["theme"];
    const layout = payload["layout"];
    if (theme !== undefined && !(PREF_THEMES as ReadonlyArray<unknown>).includes(theme)) {
      return yield* new InvalidInput({ message: "theme is invalid." });
    }
    if (layout !== undefined && !(PREF_LAYOUTS as ReadonlyArray<unknown>).includes(layout)) {
      return yield* new InvalidInput({ message: "layout is invalid." });
    }
    const saved = yield* ctx.shared.store.setPrefs(String(session["accountId"]), {
      ...(theme === undefined ? {} : { theme: theme as (typeof PREF_THEMES)[number] }),
      ...(layout === undefined ? {} : { layout: layout as (typeof PREF_LAYOUTS)[number] }),
    });
    const cookie = typeof theme === "string" ? themeCookie(ctx, theme) : undefined;
    return wantsJson(ctx)
      ? json(200, { ok: true, ...saved }, cookie === undefined ? [] : [["Set-Cookie", cookie]])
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
      return yield* managementReply(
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
        info !== undefined ? 400 : 404,
      );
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
    return yield* managementReply(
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
      result !== undefined ? 200 : 404,
    );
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
      return wantsJson(ctx) ? jsonError(404, "Draft not found.") : notFoundReply(ctx);
    }
    const sharingAction = SHARING_ACTIONS[action];
    if (sharingAction !== undefined && canEdit(role)) {
      const result = yield* changeSharing(ctx, identity, ref, sharingAction, payload);
      // The share page sends `next`, so a form post returns to it with its `?return=`.
      const nextPath = safeNextPath(nextField(payload), `/dashboard/drafts/${ref}`);
      return wantsJson(ctx) ? json(200, result) : redirect(ctx, nextPath);
    }
    if (role !== "owner" || sharingAction !== undefined) {
      return jsonError(403, "Forbidden");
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

const postKey = (ctx: Ctx, session: Doc, payload: Doc): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const accountId = String(session["accountId"]);
    yield* rateAllowed(ctx, `keys:${accountId}`, 10, 3600);
    const name = payload["name"];
    const result = yield* ctx.shared.store.createKey(
      accountId,
      typeof name === "string" ? name : null,
    );
    const apiKey = result["apiKey"] as Doc;
    yield* auditEvent(ctx, "key.create", session, "api_key", String(apiKey["id"]));
    // A secret page: server markup only, no state and no script.
    const shown = yield* renderKeyOnce(
      ctx.baseUrl,
      themeOf(webTheme(ctx)),
      { name: String(apiKey["name"] ?? ""), token: String(result["token"] ?? "") },
      brandOf(ctx),
    );
    return pageReply(200, shown, { web: true });
  });

type PostRoute = (ctx: Ctx, session: Doc, payload: Doc) => Effect.Effect<Reply, Early | StoreError>;

/** Fixed-path form posts. Draft, key and public-share paths match by pattern below. */
const POST_ROUTES: ReadonlyMap<string, PostRoute> = new Map<string, PostRoute>([
  ["/dashboard/bulk", postBulk],
  ["/dashboard/theme", postTheme],
  ["/dashboard/prefs", postPrefs],
  ["/auth/sign-out", (ctx, session) => signOut(ctx, session)],
  ["/connect/code", (ctx, session) => mintConnectCode(ctx, session)],
  ["/cli/activate", postActivate],
  ["/cli/auth/keys", postKey],
]);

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
    const route = POST_ROUTES.get(path);
    if (route !== undefined) {
      return yield* route(ctx, session, payload);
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

/** Drafts per dashboard page when `?limit` is absent, and the most one page may hold. */

/**
 * The layout a dashboard visit opens in: an explicit `?layout=`, else the `pb_layout` cookie that
 * the page sets on a choice, else the saved account preference (`undefined`: keep the chrome's).
 */
const layoutOverride = (ctx: Ctx, query: Record<string, string>): "grid" | "list" | undefined => {
  const named = [query["layout"], parseCookies(ctx.header("Cookie"))["pb_layout"]];
  return named.find((value): value is "grid" | "list" => value === "grid" || value === "list");
};

const getDashboard = (ctx: Ctx, session: Doc, nonce: string): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const identity = identityOf(session);
    const accountId = String(session["accountId"]);
    const query = queryValues(ctx.query);
    const publisher = canPublish(identity, config.auth);
    const { limit, offset } = pageWindow(query, DASHBOARD_PAGE, MAX_DASHBOARD_PAGE);
    // The shared list is read only for the shared view. Every other view needs just its count.
    const dashboardState = (view: string) =>
      Effect.gen(function* () {
        const shared =
          view === "shared"
            ? { sharedDrafts: yield* sharedDrafts(ctx, identity) }
            : { sharedCount: yield* sharedDraftCount(ctx, identity) };
        return yield* store.queryDashboard(config.auth, accountId, ctx.baseUrl, {
          view,
          q: query["q"] ?? "",
          sort: query["sort"] ?? "",
          direction: query["dir"] ?? "",
          group: query["group"] ?? "time",
          tag: query["tag"] ?? "",
          repo: query["repo"] ?? "",
          limit,
          offset,
          ...shared,
        });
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
    const chrome = chromeFor(ctx, session, "drafts", state["theme"], publisher);
    const layout = layoutOverride(ctx, query) ?? chrome.layout;
    return yield* managementReply(dashboardProps({ ...chrome, layout }, state), nonce, "Drafts");
  });

const getActivate = (ctx: Ctx, session: Doc, nonce: string): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const code = parseQs(ctx.query)["code"]?.[0] ?? "";
    const info = code === "" ? undefined : yield* store.deviceLogin(code);
    const normalized = normalizeUserCode(code);
    const sourceIp = yield* deviceSource(ctx, normalized);
    return yield* managementReply(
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
  });

export const getDraftDetail = (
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
      return wantsJson(ctx) ? jsonError(404, "Draft not found.") : notFoundReply(ctx);
    }
    const draftId = String(draft["draftId"]);
    if (!canEdit(role)) {
      const slug = draft["slug"];
      const ref = truthy(slug) ? String(slug) : draftId;
      return redirect(ctx, draftKind(draft) === "doc" ? `/d/${ref}/share` : `/f/${ref}`);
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
    return yield* managementReply(
      detailProps(chromeFor(ctx, session, "drafts", webTheme(ctx)), detail, sharing, role),
      nonce,
      typeof shown["title"] === "string" && shown["title"] !== "" ? shown["title"] : draftId,
    );
  });

// --- The `/f/<ref>` viewer ----------------------------------------------------------------------

/** One tab opening the page: not a range read, not a signed API call, not a tool or an embed. */
const isBrowserNavigation = (ctx: Ctx): boolean => {
  const dest = ctx.header("Sec-Fetch-Dest");
  return (
    !ctx.isHead &&
    wantsHtml(ctx) &&
    ctx.header("Range") === undefined &&
    ctx.header("Authorization") === undefined &&
    (dest === undefined || dest === "document") &&
    !/^(?:pressbed|curl|wget|python|node|undici|go-http|okhttp)/iu.test(
      ctx.header("User-Agent") ?? "",
    )
  );
};

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

/** The `ViewerData` of one asset draft, for a reader who passed the gate with `role`. */
const viewerData = (
  ctx: Ctx,
  session: Doc,
  draft: Doc,
  role: string,
): Effect.Effect<ViewerData, StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const draftId = String(draft["draftId"]);
    const detail = yield* store.draftDetailAny(draftId, ctx.baseUrl);
    const shown = yield* store.cardOf(detail["draft"] as Doc, ctx.baseUrl);
    const owner = role === "owner" || role === "admin";
    const ref = asString(draft["slug"]) || draftId;
    const kind = asString(draft["kind"]) ?? "file";
    const page = `${ctx.baseUrl.replace(/\/+$/u, "")}/f/${ref}`;
    // A root-relative link needs the base path of a `/docs` style mount, or it leaves the mount.
    const prefix = prefixOf(ctx.baseUrl);
    const meta = asDoc(shown["mediaMeta"]) ?? {};
    const derived = asDoc(shown["derivatives"]) ?? {};
    const derivative = (name: string): string =>
      name in derived ? `${prefix}/f/${ref}/derivatives/${name}` : "";
    const version = Number(draft["latestVersionNumber"] ?? 1);
    let files: ReadonlyArray<{ readonly path: string; readonly size: number }> = [];
    let filesTotal = 0;
    if (kind === "site") {
      const listed = yield* store.listSiteFiles(draftId, version, 0, MANIFEST_PAGE);
      files = listed.files.map((file) => ({ path: file.path, size: file.sizeBytes }));
      filesTotal = listed.total;
    } else {
      const listed = yield* store.listArchiveEntries(draftId, 0, MANIFEST_PAGE);
      files = (listed?.files ?? []).map((file) => ({ path: file.path, size: file.sizeBytes }));
      filesTotal = listed?.total ?? 0;
    }
    // The neighbours are the owner's own live drafts, in the order of the dashboard: two indexed
    // lookups, not the whole library.
    const adjacent =
      role === "owner"
        ? yield* store.adjacentDrafts(String(session["accountId"]), draftId, ctx.baseUrl)
        : { prev: null, next: null };
    const near = (item: Adjacent["prev"]) =>
      item === null
        ? { href: "", title: "" }
        : {
            href: `${prefix}/${item.kind === "doc" ? "d" : "f"}/${item.ref}`,
            title: item.title,
          };
    const before = near(adjacent.prev);
    const after = near(adjacent.next);
    const agent = asString(shown["provenanceAgent"]) ?? "";
    const source = asString(shown["provenanceSource"]) ?? "";
    const siteUrl = kind === "site" ? ((yield* siteLinkOf(ctx, draft))?.siteUrl ?? "") : "";
    return {
      draftId,
      ref,
      title: asString(shown["title"]) || asString(draft["filename"]) || ref,
      description: asString(shown["description"]) ?? "",
      kind,
      mimeType: asString(shown["mimeType"]) ?? "",
      archive: isZipFile(asString(draft["filename"]), asString(shown["mimeType"])),
      sizeBytes: count(shown["sizeBytes"]),
      sha256: asString(shown["sha256"]) ?? "",
      tags: owner ? ((shown["tags"] ?? []) as ReadonlyArray<string>) : [],
      updatedAt: asString(shown["updatedAt"]) ?? "",
      provenance: agent || source,
      repo: [asString(shown["repoOrg"]), asString(shown["repoName"])]
        .filter((part): part is string => part !== undefined && part !== "")
        .join("/"),
      pageUrl: page,
      rawUrl: `${prefix}/f/${ref}/raw`,
      downloadUrl: `${prefix}/f/${ref}/${kind === "site" ? "archive" : "raw"}`,
      getCommand: `pressbed get ${page}`,
      autoSummary: asString(shown["autoSummary"]) ?? "",
      transcript: asString(shown["transcript"]) ?? "",
      pipelineStatus: asString(shown["pipelineStatus"]) ?? "",
      pipelineDone: count(shown["pipelineDone"]),
      pipelineTotal: count(shown["pipelineTotal"]),
      width: count(meta["width"]),
      height: count(meta["height"]),
      durationSeconds: count(meta["durationSeconds"]),
      posterUrl: derivative("poster") || derivative("thumb"),
      shotUrl: derivative("site_shot"),
      siteUrl,
      files,
      filesTotal,
      prevHref: before.href,
      prevTitle: before.title,
      nextHref: after.href,
      nextTitle: after.title,
      canEdit: owner,
      trashed: truthy(shown["trashedAt"]),
      expiresAt: asString(shown["expiresAt"]) ?? "",
    };
  });

/**
 * The viewer page of `/f/<ref>`: a signed-in browser tab that opens an asset draft gets the page.
 * Everything else (a tool, a range read, an embed, a reader with no dashboard role) is `undefined`,
 * and the route sends the bytes as before.
 */
export const fileViewerPage = (
  ctx: Ctx,
  ref: string,
): Effect.Effect<Reply | undefined, Early | StoreError> =>
  Effect.gen(function* () {
    const renewed = yield* renewFrameLease(ctx, ref);
    if (renewed !== undefined) {
      return renewed;
    }
    if (!isBrowserNavigation(ctx)) {
      return undefined;
    }
    // An artifact never takes the viewer path: its shell frames the document from the site origin.
    const shell = yield* artifactShellPage(ctx, ref);
    if (shell !== undefined) {
      return shell;
    }
    const read = yield* readSession(ctx);
    if (read === undefined) {
      return undefined;
    }
    const found: Doc = {
      ...read,
      prefs: yield* ctx.shared.store.getPrefs(String(read["accountId"])),
    };
    const [draft, role] = yield* dashboardRole(ctx, identityOf(found), ref.toLowerCase());
    if (draft === undefined || role === null || draftKind(draft) === "doc") {
      return undefined;
    }
    // The raw route holds the gate (expiry, disabled and trash): let it answer a closed draft.
    yield* gateDraft(ctx, ref.toLowerCase(), false, draft);
    if (draftKind(draft) === "site" && !ctx.isHead) {
      // A site has no raw read to audit, so the viewer open is the view.
      yield* auditView(
        ctx,
        found,
        "session",
        String(draft["draftId"]),
        Number(draft["latestVersionNumber"] ?? 1),
        "site",
      );
    }
    const viewer = yield* viewerData(ctx, found, draft, role);
    const origin = viewer.siteUrl === "" ? "" : (URL.parse(viewer.siteUrl)?.origin ?? "");
    const publisher = canPublish(identityOf(found), ctx.shared.config.auth);
    return yield* managementReply(
      viewerProps(chromeFor(ctx, found, "drafts", webTheme(ctx), publisher), viewer),
      tokenUrlsafe(16),
      viewer.title,
      200,
      origin,
    );
  });

const getKeys = (ctx: Ctx, session: Doc, nonce: string): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const keys = yield* ctx.shared.store.listKeys(String(session["accountId"]));
    return yield* managementReply(
      keysProps(chromeFor(ctx, session, "keys", webTheme(ctx)), keys),
      nonce,
      "API keys",
    );
  });

type GetRoute = (ctx: Ctx, session: Doc, nonce: string) => Effect.Effect<Reply, StoreError>;

/** Fixed-path management pages. Draft pages match by pattern below. */
const GET_ROUTES: ReadonlyMap<string, GetRoute> = new Map<string, GetRoute>([
  ["/dashboard", getDashboard],
  ["/connect", connectPage],
  ["/cli/activate", getActivate],
  ["/cli/auth", getKeys],
]);

const handleGet = (
  ctx: Ctx,
  session: Doc,
  path: string,
  draftMatch: RegExpExecArray | null,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    // Each management page gets a new nonce, so only its own dashboard.js can run.
    const nonce = tokenUrlsafe(16);
    const route = GET_ROUTES.get(path);
    if (route !== undefined) {
      return yield* route(ctx, session, nonce);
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
    if (path === "/artifacts" || path === "/artifacts/") {
      return method === "GET" ? yield* galleryPage(ctx) : notFoundReply(ctx);
    }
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
    const read = yield* readSession(ctx);
    const found =
      read === undefined
        ? undefined
        : { ...read, prefs: yield* ctx.shared.store.getPrefs(String(read["accountId"])) };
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
