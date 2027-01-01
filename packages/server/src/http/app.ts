/**
 * Request dispatch: one `Ctx` in, one `Reply` out. Port of `do_GET`, `route_get`, `do_POST`,
 * `management_request` and `dispatch_management` in `tailplan_server.py`.
 */
import * as Themes from "@pressbed/themes";
import * as Ui from "@pressbed/ui";
import { Effect, Match, Option } from "effect";
import type { StoreError } from "../store/errors.ts";
import { nowIso } from "../store/util.ts";
import { checkReady, lookupAsset } from "../web/assets.ts";
import { renderGallery } from "../web/gallery.ts";
import { home, connectSpecs } from "../web/home.ts";
import { Early } from "./context.ts";
import {
  ARCHIVE_ROUTE_RE,
  DERIVATIVE_ROUTE_RE,
  FILE_ROUTE_RE,
  serveDerivative,
  serveFile,
  serveSiteArchive,
} from "./file-serve.ts";
import type { Ctx, Reply } from "./context.ts";
import { asset, assetNotModified, html, json, jsonError } from "./reply.ts";
import { READ_ONLY_ROUTE, SNAPSHOT_BLOB_RE, SNAPSHOT_IMPORT_ROUTE } from "./routes/admin.ts";
import { managementApi } from "./routes/api.ts";
import { artifactRoutes } from "./routes/artifacts.ts";
import { realtimeRoutes } from "./routes/realtime.ts";
import { mcpMethodNotAllowed, mcpRequest } from "./routes/mcp.ts";
import { oidcRequest } from "./routes/oidc.ts";
import { fileViewerPage, managementWeb } from "./routes/pages.ts";
import { handleCheck, handleUpload } from "./routes/uploads.ts";
import { PREVIEW_ROUTE_RE, SOURCE_ROUTE_RE } from "./security.ts";
import { notFoundReply, tailscaleLogin } from "./session.ts";
import { dispatchSite } from "./site.ts";
import { parseDraftRoute, servePreview, serveSource, serveViewer } from "./viewer.ts";

/** The reply for a store failure that no route handled, as `dispatch_management` maps it. */
export const storeErrorReply = (error: StoreError): Reply =>
  Match.valueTags(error, {
    PermissionDenied: (problem) => jsonError(403, problem.message || "Forbidden"),
    PolicyLimit: (problem) => jsonError(422, problem.message),
    InvalidInput: (problem) =>
      jsonError(400, problem.message || "Request fields or body are invalid."),
    NotFoundError: (problem) => jsonError(404, problem.message),
    IdempotencyConflict: (problem) => jsonError(409, problem.message),
    ConflictError: (problem) =>
      json(409, {
        ok: false,
        error: problem.message,
        ...(problem.code ? { code: problem.code } : {}),
      }),
    StorageError: () => jsonError(503, "Storage unavailable."),
  });

const internalError = (): Reply => jsonError(500, "Internal server error.");

const viewerMissKey = (ctx: Ctx): string => {
  const identity = tailscaleLogin(ctx);
  return identity !== undefined
    ? `viewer-404:login:${identity.login.toLowerCase()}`
    : `viewer-404:ip:${ctx.sourceIp}`;
};

/** Run `route` behind the viewer-miss limiter: a client that keeps asking for missing drafts waits. */
const withMissLimit = (
  ctx: Ctx,
  route: Effect.Effect<Reply, Early | StoreError>,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { missLimiter, config } = ctx.shared;
    const key = viewerMissKey(ctx);
    const limit = config.viewer404Limit;
    const wait = yield* missLimiter.wait(key, limit);
    if (wait > 0) {
      return jsonError(429, "Too many missing drafts. Try again later.", [
        ["Retry-After", String(wait)],
      ]);
    }
    const reply = yield* Effect.catchTag(route, "Early", (early) => Effect.succeed(early.reply));
    if (reply.status === 404) {
      yield* missLimiter.record(key, limit);
    }
    return reply;
  });

const readiness = (ctx: Ctx): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    // A read-only server serves reads: its readiness must not need a write.
    yield* (yield* ctx.shared.writeFence.isReadOnly)
      ? ctx.shared.store.checkReadable
      : ctx.shared.store.checkReady;
    yield* Themes.renderEngine;
    yield* Themes.catalog;
    yield* Effect.try(() => Ui.catalog());
    yield* Effect.try(() => Ui.chunks());
    yield* Effect.try(() => checkReady());
  });

const MANAGEMENT_PREFIXES = ["/api/", "/dashboard", "/cli/auth", "/auth/"] as const;

const isManagementPath = (path: string): boolean =>
  MANAGEMENT_PREFIXES.some((prefix) => path.startsWith(prefix)) ||
  path === "/cli/activate" ||
  path === "/artifacts" ||
  path === "/artifacts/" ||
  path === "/connect";

const catalogReply = (effect: Effect.Effect<unknown, Themes.ThemeError>): Effect.Effect<Reply> =>
  Effect.match(effect, {
    onSuccess: (value) => json(200, value),
    onFailure: (problem) => jsonError(503, problem.message),
  });

/** `route_get`. */
const routeGet = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const path = ctx.routePath;
    const preview = PREVIEW_ROUTE_RE.exec(path);
    if (preview !== null) {
      return yield* servePreview(
        ctx,
        { ref: String(preview[1]), version: preview[2], kind: String(preview[3]) },
        ctx.isHead,
      );
    }
    if (path.startsWith("/assets/")) {
      const found = lookupAsset(path.slice("/assets/".length));
      if (found === undefined) {
        return notFoundReply(ctx);
      }
      // A client that holds the asset gets a 304 without any compression work.
      return (
        assetNotModified(found.contentType, found.etag, ctx.header("If-None-Match")) ??
        asset(
          found.body,
          found.contentType,
          found.etag,
          ctx.headerAll("accept-encoding").join(", ") || undefined,
        )
      );
    }
    const source = SOURCE_ROUTE_RE.exec(path);
    if (source !== null) {
      return yield* serveSource(ctx, String(source[1]));
    }
    if (path === "/ui" || path === "/ui/") {
      // Public and read-only. The page has no script and no form, so the strict CSP holds.
      return html(200, renderGallery(ctx.baseUrl));
    }
    if (path === "/api/ui") {
      return yield* Effect.match(
        Effect.try(() => Ui.catalog()),
        {
          onSuccess: (value) => json(200, value),
          onFailure: () => jsonError(503, "Pressbed UI catalog unavailable."),
        },
      );
    }
    if (path === "/api/themes") {
      return yield* catalogReply(Themes.catalog);
    }
    if (path === "/api/typography") {
      return yield* catalogReply(Themes.typographyCatalog);
    }
    if (path === "/healthz") {
      return json(200, {
        ok: true,
        service: "tailplan",
        build: ctx.shared.buildId,
        time: yield* nowIso,
      });
    }
    if (path === "/readyz") {
      return yield* Effect.match(readiness(ctx), {
        onSuccess: () => json(200, { ok: true, service: "tailplan", build: ctx.shared.buildId }),
        onFailure: () => json(503, { ok: false, service: "tailplan", build: ctx.shared.buildId }),
      });
    }
    if (isManagementPath(path)) {
      return yield* managementRequest(ctx, "GET", path);
    }
    const derivative = DERIVATIVE_ROUTE_RE.exec(path);
    if (derivative !== null) {
      return yield* serveDerivative(ctx, String(derivative[1]), String(derivative[2]));
    }
    const archive = ARCHIVE_ROUTE_RE.exec(path);
    if (archive !== null) {
      return yield* serveSiteArchive(ctx, String(archive[1]));
    }
    const file = FILE_ROUTE_RE.exec(path);
    if (file !== null) {
      // A signed-in browser tab on `/f/<ref>` gets the viewer; every other read gets the bytes.
      const viewer = path.endsWith("/raw")
        ? undefined
        : yield* fileViewerPage(ctx, String(file[1]));
      return viewer ?? (yield* serveFile(ctx, String(file[1])));
    }
    const route = parseDraftRoute(path);
    if (route !== undefined) {
      return yield* serveViewer(ctx, route, path, ctx.query, ctx.isHead);
    }
    if (path === "/" || path === "") {
      return html(200, home(ctx.baseUrl, connectSpecs()));
    }
    return notFoundReply(ctx);
  });

/** `dispatch_management`: OIDC, the JSON API and the web pages, with the store-error mapping. */
const dispatchManagement = (
  ctx: Ctx,
  method: string,
  path: string,
): Effect.Effect<Reply, Early | StoreError> => {
  const route = path.startsWith("/auth/oidc/")
    ? oidcRequest(ctx, method, path)
    : path.startsWith("/api/")
      ? Effect.flatMap(realtimeRoutes.handle(ctx, method, path), (live) =>
          live === undefined
            ? Effect.flatMap(artifactRoutes.handle(ctx, method, path), (reply) =>
                reply === undefined ? managementApi(ctx, method, path) : Effect.succeed(reply),
              )
            : Effect.succeed(live),
        )
      : managementWeb(ctx, method, path);
  return Effect.catch(route, (error) =>
    error instanceof Early ? Effect.fail(error) : Effect.succeed(storeErrorReply(error)),
  );
};

/** `management_request`: a write to a draft route also counts missing drafts. */
const managementRequest = (
  ctx: Ctx,
  method: string,
  path: string,
): Effect.Effect<Reply, Early | StoreError> => {
  const limited =
    (method === "POST" || method === "PATCH" || method === "DELETE") &&
    (path.startsWith("/dashboard/drafts/") || path.startsWith("/api/drafts/"));
  return limited
    ? withMissLimit(ctx, dispatchManagement(ctx, method, path))
    : dispatchManagement(ctx, method, path);
};

const doGet = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> => {
  const path = ctx.routePath;
  return path.startsWith("/d/") ||
    path.startsWith("/f/") ||
    path.startsWith("/dashboard/drafts/") ||
    path.startsWith("/api/drafts/") ||
    SOURCE_ROUTE_RE.test(path)
    ? withMissLimit(ctx, routeGet(ctx))
    : routeGet(ctx);
};

const doPost = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> => {
  const path = ctx.routePath;
  if (path === "/api/check") {
    return handleCheck(ctx);
  }
  if (path === "/api/uploads") {
    return handleUpload(ctx);
  }
  if (path === "/mcp") {
    return mcpRequest(ctx, dispatch);
  }
  return managementRequest(ctx, "POST", path);
};

const unsupported = (): Reply => html(501, "Unsupported method");

/** The reply for a write that the READ_ONLY fence stops. */
export const readOnlyReply = (): Reply =>
  json(503, { ok: false, code: "read_only", error: "Pressbed is read-only. Writes are paused." }, [
    ["Retry-After", "30"],
  ]);

/**
 * A request that changes state: every POST, PATCH and DELETE, and the OIDC callback, which mints a
 * session on a GET. The admin read-only toggle is exempt, so an admin can always lift the fence.
 */
const isWrite = (ctx: Ctx): boolean =>
  ctx.routePath !== READ_ONLY_ROUTE &&
  // The one write a fenced server takes: a snapshot into an empty store.
  ctx.routePath !== SNAPSHOT_IMPORT_ROUTE &&
  // Blob objects go in before the import, and the import needs a fenced, empty target.
  !SNAPSHOT_BLOB_RE.test(ctx.routePath) &&
  // A dry-run upload check stores nothing.
  ctx.routePath !== "/api/check" &&
  // Each MCP write enters the fence at its tool handler or the HTTP route it dispatches.
  ctx.routePath !== "/mcp" &&
  (ctx.method === "POST" ||
    ctx.method === "PUT" ||
    ctx.method === "PATCH" ||
    ctx.method === "DELETE" ||
    ctx.routePath === "/auth/oidc/callback");

const manage = (ctx: Ctx) => managementRequest(ctx, ctx.method, ctx.routePath);
const METHOD_ROUTES = new Map<string, (ctx: Ctx) => Effect.Effect<Reply, Early | StoreError>>([
  ["GET", doGet],
  ["HEAD", doGet],
  ["POST", doPost],
  ["PUT", manage],
  ["PATCH", manage],
  ["DELETE", manage],
]);

const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
const resourceBase = (ctx: Ctx) => ctx.baseUrl.replace(/\/+$/u, "");

const protectedResource = (ctx: Ctx) => {
  const issuer = ctx.shared.oidc?.issuer;
  return json(200, {
    resource: ctx.shared.config.auth.policy.personal?.mcp_resource ?? `${resourceBase(ctx)}/mcp`,
    bearer_methods_supported: ["header"],
    scopes_supported: ["pressbed:read", "pressbed:write"],
    resource_name: "Pressbed",
    ...(issuer ? { authorization_servers: [issuer] } : {}),
  });
};

/** Answer one request. Never fails: every failure becomes a reply. */
export const dispatch = (ctx: Ctx): Effect.Effect<Reply> => {
  if (ctx.listener.name === "site") {
    return dispatchSite(ctx);
  }
  if (
    (ctx.method === "GET" || ctx.method === "HEAD") &&
    (ctx.routePath === RESOURCE_METADATA || ctx.routePath === `${RESOURCE_METADATA}/mcp`)
  ) {
    return Effect.succeed(protectedResource(ctx));
  }
  if (ctx.routePath === "/mcp" && ctx.method !== "POST") {
    return Effect.succeed(mcpMethodNotAllowed());
  }
  const route = METHOD_ROUTES.get(ctx.method)?.(ctx);
  if (route === undefined) {
    return Effect.succeed(unsupported());
  }
  // A write is admitted and counted in one step, so a freeze waits for it; reads skip the fence.
  const fenced = isWrite(ctx)
    ? Effect.map(ctx.shared.writeFence.admit(route), Option.getOrElse(readOnlyReply))
    : route;
  const served = fenced.pipe(
    Effect.catch((error) =>
      Effect.succeed(error instanceof Early ? error.reply : storeErrorReply(error)),
    ),
    Effect.catchDefect(() => Effect.succeed(internalError())),
  );
  return ctx.routePath !== "/mcp"
    ? served
    : Effect.map(served, (reply): Reply =>
        reply.status === 401
          ? {
              ...reply,
              headers: [
                ...reply.headers,
                [
                  "WWW-Authenticate",
                  `Bearer resource_metadata="${resourceBase(ctx)}${RESOURCE_METADATA}/mcp"`,
                ],
              ],
            }
          : reply,
      );
};
