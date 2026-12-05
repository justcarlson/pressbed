/**
 * Request dispatch: one `Ctx` in, one `Reply` out. Port of `do_GET`, `route_get`, `do_POST`,
 * `management_request` and `dispatch_management` in `tailplan_server.py`.
 */
/* oxlint-disable executor/no-switch-statement, executor/no-manual-tag-check, executor/no-unknown-error-message, executor/no-redundant-primitive-cast -- exhaustive match over the typed store errors, and regex groups that are always strings */
import * as Themes from "@pressbed/themes";
import * as Ui from "@pressbed/ui";
import { Effect, Option } from "effect";
import type { StoreError } from "../store/errors.ts";
import { nowIso } from "../store/util.ts";
import { checkReady, lookupAsset } from "../web/assets.ts";
import { renderGallery } from "../web/gallery.ts";
import { home, connectSpecs } from "../web/home.ts";
import { Early } from "./context.ts";
import type { Ctx, Reply } from "./context.ts";
import { asset, html, json } from "./reply.ts";
import { READ_ONLY_ROUTE, SNAPSHOT_IMPORT_ROUTE } from "./routes/admin.ts";
import { managementApi } from "./routes/api.ts";
import { oidcRequest } from "./routes/oidc.ts";
import { managementWeb } from "./routes/pages.ts";
import { handleCheck, handleUpload } from "./routes/uploads.ts";
import { PREVIEW_ROUTE_RE, SOURCE_ROUTE_RE } from "./security.ts";
import { notFoundReply, tailscaleLogin } from "./session.ts";
import { parseDraftRoute, servePreview, serveSource, serveViewer } from "./viewer.ts";

/** The reply for a store failure that no route handled, as `dispatch_management` maps it. */
export const storeErrorReply = (error: StoreError): Reply => {
  switch (error._tag) {
    case "PermissionDenied":
      return json(403, { ok: false, error: error.message || "Forbidden" });
    case "PolicyLimit":
      return json(422, { ok: false, error: error.message });
    case "InvalidInput":
      return json(400, {
        ok: false,
        error: error.message || "Request fields or body are invalid.",
      });
    case "NotFoundError":
      return json(404, { ok: false, error: error.message });
    case "IdempotencyConflict":
      return json(409, { ok: false, error: error.message });
    case "ConflictError":
      return json(409, {
        ok: false,
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
      });
    case "StorageError":
      return json(503, { ok: false, error: "Storage unavailable." });
  }
};

const internalError = (): Reply => json(500, { ok: false, error: "Internal server error." });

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
      return json(429, { ok: false, error: "Too many missing drafts. Try again later." }, [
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
  path === "/connect";

const catalogReply = (
  effect: Effect.Effect<unknown, unknown>,
  failure: string,
): Effect.Effect<Reply> =>
  Effect.match(effect, {
    onSuccess: (value) => json(200, value),
    onFailure: (error) =>
      json(503, {
        ok: false,
        error:
          typeof error === "object" && error !== null && "message" in error
            ? String((error as { message: unknown }).message)
            : failure,
      }),
  });

/** `route_get`. */
const routeGet = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const path = ctx.routePath;
    const preview = PREVIEW_ROUTE_RE.exec(path);
    if (preview !== null) {
      return yield* servePreview(
        ctx,
        { ref: preview[1] as string, version: preview[2], kind: preview[3] as string },
        ctx.isHead,
      );
    }
    if (path.startsWith("/assets/")) {
      const found = lookupAsset(path.slice("/assets/".length));
      return found === undefined
        ? notFoundReply(ctx)
        : asset(
            found.body,
            found.contentType,
            found.etag,
            ctx.headerAll("accept-encoding").join(", ") || undefined,
          );
    }
    const source = SOURCE_ROUTE_RE.exec(path);
    if (source !== null) {
      return yield* serveSource(ctx, source[1] as string);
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
          onFailure: () => json(503, { ok: false, error: "Pressbed UI catalog unavailable." }),
        },
      );
    }
    if (path === "/api/themes") {
      return yield* catalogReply(Themes.catalog, "Theme catalog unavailable.");
    }
    if (path === "/api/typography") {
      return yield* catalogReply(Themes.typographyCatalog, "Typography catalog unavailable.");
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
      ? managementApi(ctx, method, path)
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
  // A dry-run upload check stores nothing.
  ctx.routePath !== "/api/check" &&
  (ctx.method === "POST" ||
    ctx.method === "PATCH" ||
    ctx.method === "DELETE" ||
    ctx.routePath === "/auth/oidc/callback");

/** Answer one request. Never fails: every failure becomes a reply. */
export const dispatch = (ctx: Ctx): Effect.Effect<Reply> => {
  let route: Effect.Effect<Reply, Early | StoreError>;
  switch (ctx.method) {
    case "GET":
    case "HEAD":
      route = doGet(ctx);
      break;
    case "POST":
      route = doPost(ctx);
      break;
    case "PATCH":
    case "DELETE":
      route = managementRequest(ctx, ctx.method, ctx.routePath);
      break;
    default:
      return Effect.succeed(unsupported());
  }
  // A write is admitted and counted in one step, so a freeze waits for it; reads skip the fence.
  const fenced = isWrite(ctx)
    ? Effect.map(ctx.shared.writeFence.admit(route), Option.getOrElse(readOnlyReply))
    : route;
  return fenced.pipe(
    Effect.catch((error) =>
      Effect.succeed(error instanceof Early ? error.reply : storeErrorReply(error)),
    ),
    Effect.catchDefect(() => Effect.succeed(internalError())),
  );
};
