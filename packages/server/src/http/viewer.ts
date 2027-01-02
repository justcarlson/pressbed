/**
 * Draft pages: `/d/*` reads, share previews, `preview.png` and the source API.
 *
 * Port of `parse_draft_route`, `serve_viewer`, `serve_preview`, `serve_source`, the top-bar chrome
 * helpers and `audit_view` in `tailplan_server.py`.
 */
import { Brand, HtmlRewriters, ShareCard } from "@pressbed/core";
import { Effect } from "effect";
import { ROLE_RANK, draftRole, sharedRole } from "../store/rbac.ts";
import type { Grant } from "../store/rbac.ts";
import type { StoreError } from "../store/errors.ts";
import { titleFromHtml } from "../store/util.ts";
import type { Doc } from "../store/util.ts";
import { stop } from "./context.ts";
import type { PreviewRendererVersion } from "./preview-card.ts";
import type { Ctx, Early, Reply, Who } from "./context.ts";
import { parseQs, unquoteStrict } from "@pressbed/themes/pyurl";
import {
  document,
  draftRedirect,
  json,
  jsonError,
  PRIVATE_NO_STORE,
  rateLimited,
  SHARE_CARD_VARY,
  storageUnavailable,
  unauthorized,
  urlHostname,
  viewRedirect,
} from "./reply.ts";
import {
  asGrant,
  asIdentity,
  apiIdentity,
  auditEvent,
  draftViewer,
  gateDraft,
  notFoundReply,
  relativeTarget,
  str,
  viewCredentials,
} from "./session.ts";
import { DRAFT_REF_RE } from "./security.ts";

export interface DraftRoute {
  readonly ref: string;
  readonly version: number | undefined;
  readonly parts: ReadonlyArray<string>;
  readonly rawAlias: boolean;
  readonly rawWithSlash: boolean;
  readonly pagePath: string;
}

/** Parse `/d/<ref>[/v/<n>][/<page>]`; `undefined` for anything that is not a draft route. */
export const parseDraftRoute = (path: string): DraftRoute | undefined => {
  if (!path.startsWith("/d/")) {
    return undefined;
  }
  const segments: Array<string> = [];
  for (const raw of path.split("/").slice(1)) {
    const decoded = unquoteStrict(raw);
    if (decoded === undefined) {
      return undefined;
    }
    if (decoded.includes("/") || decoded.includes("\\") || decoded.includes("\u0000")) {
      return undefined;
    }
    if (decoded === "." || decoded === "..") {
      return undefined;
    }
    segments.push(decoded);
  }
  if (segments.length < 2 || segments[0] !== "d" || !DRAFT_REF_RE.test(String(segments[1]))) {
    return undefined;
  }
  const ref = String(segments[1]).toLowerCase();
  let parts = segments.slice(2);
  let version: number | undefined;
  if (parts.length > 0 && parts[0] === "v") {
    if (parts.length < 2 || !/^[1-9][0-9]{0,8}$/.test(String(parts[1]))) {
      return undefined;
    }
    version = Number.parseInt(String(parts[1]), 10);
    parts = parts.slice(2);
  }
  let rawAlias = false;
  let rawWithSlash = false;
  if (
    parts.length > 0 &&
    (parts[0] === "raw" || parts[0] === "content") &&
    (parts.length === 1 || (parts.length === 2 && parts[1] === ""))
  ) {
    rawAlias = true;
    rawWithSlash = parts.length === 2 && parts[1] === "";
    parts = [""];
  }
  return { ref, version, parts, rawAlias, rawWithSlash, pagePath: parts.join("/") };
};

// --- Top bar -----------------------------------------------------------------------------------

/** The stored bytes with no top bar: API and CLI reads, read-back checks and `?chrome=0`. */
export const chromeBypassed = (ctx: Ctx): boolean => {
  if (ctx.header("Authorization")) {
    return true;
  }
  if (Brand.isCliUserAgent(ctx.header("User-Agent"))) {
    return true;
  }
  const query = parseQs(ctx.query, true);
  return "verify" in query || (query["chrome"] ?? []).includes("0");
};

const passiveCanManage = (
  ctx: Ctx,
  identity: Who,
  draft: Doc,
  grants: ReadonlyArray<Grant>,
): boolean => {
  if (identity["ownerLogin"] && (draft["accountId"] ?? "local") === "local") {
    return true;
  }
  const auth = ctx.shared.config.auth;
  const resolved = auth.policy.resolve({
    email: str(identity["email"]) ?? null,
    emailVerified: Boolean(identity["emailVerified"]),
    groups: [],
    tailscaleLogin: str(identity["tailscaleLogin"]) ?? null,
  });
  if (resolved !== null && resolved.instanceRole === "admin") {
    return true;
  }
  const role = sharedRole(asIdentity(identity) as never, draft, grants, auth);
  return role !== null && (ROLE_RANK[role] ?? 0) >= (ROLE_RANK["editor"] ?? 0);
};

/** `manage`, `view` or `undefined` (no bar) for this reader. */
const chromeMode = (
  ctx: Ctx,
  draft: Doc,
  identity: Who | undefined,
): Effect.Effect<"manage" | "view" | undefined, StoreError> =>
  Effect.gen(function* () {
    if (identity === undefined || identity["policyMatched"] !== true) {
      return undefined; // An anonymous reader or a tailnet guest gets no bar.
    }
    const grants = (yield* ctx.shared.store.listGrants(String(draft["draftId"]))).map(asGrant);
    const role = draftRole(asIdentity(identity), draft, grants, ctx.shared.config.auth);
    if (role === null) {
      return undefined;
    }
    if (identity["passive"]) {
      return passiveCanManage(ctx, identity, draft, grants) ? "manage" : "view";
    }
    return (ROLE_RANK[role] ?? 0) >= (ROLE_RANK["editor"] ?? 0) ? "manage" : "view";
  });

/** The top bar input for this request, or `undefined` when no bar should be rendered. */
export const draftChromeInput = (
  ctx: Ctx,
  draft: Doc,
  identity: Who | undefined,
  options: { readonly title: string; readonly version: number; readonly versioned: boolean },
): Effect.Effect<HtmlRewriters.ChromeBarInput | undefined, StoreError> =>
  Effect.gen(function* () {
    if (chromeBypassed(ctx)) {
      return undefined;
    }
    let reader = identity;
    if (reader === undefined) {
      // Find a signed-in or passive reader of a public draft, for the bar only. Reads state only.
      reader = (yield* draftViewer(ctx, draft, true)).identity;
    }
    const mode = yield* chromeMode(ctx, draft, reader);
    if (mode === undefined) {
      return undefined;
    }
    const base = ctx.baseUrl.replace(/\/+$/, "");
    const ref = str(draft["slug"]) || String(draft["draftId"]);
    const shareUrl = options.versioned
      ? `${base}/d/${String(draft["draftId"])}/v/${options.version}/share`
      : `${base}/d/${ref}/share`;
    return {
      base,
      manage: mode === "manage",
      draftId: String(draft["draftId"]),
      title: options.title,
      version: options.version,
      returnPath: relativeTarget(ctx),
      shareUrl,
    };
  });

/** Record a `draft.view` event for a reader. */
export const auditView = (
  ctx: Ctx,
  identity: Who,
  source: string,
  draftId: string,
  version: number,
  path: string,
): Effect.Effect<void> => {
  let detail: Doc = { version, path };
  let actor: Doc = identity;
  if (source === "tailscale_header") {
    actor = { accountId: null, email: identity["email"] || identity["tailscaleLogin"] };
    detail = { authMethod: "tailscale_header", actorLogin: identity["tailscaleLogin"], ...detail };
  }
  return auditEvent(ctx, "draft.view", actor, "draft", draftId, { detail });
};

const isMultiPage = (record: Doc | undefined): boolean =>
  record !== undefined &&
  Number(record["pageCount"] ?? 1) > 1 &&
  Array.isArray(record["pages"]) &&
  record["pages"].length > 0;

/** Map a storage failure of a view route to `503`. */
const storage = <A>(
  effect: Effect.Effect<A, StoreError | Early>,
): Effect.Effect<A, Early | StoreError> =>
  Effect.catchTag(effect as Effect.Effect<A, StoreError | Early>, "StorageError", () =>
    stop(storageUnavailable()),
  ) as Effect.Effect<A, Early | StoreError>;

export interface BuildShareCardOptions {
  readonly title: string;
  readonly version: number;
  readonly versioned: boolean;
  readonly multiPage: boolean;
  readonly shareRoute: boolean;
  /** The server's renderer. It goes on `imageUrl` as `?card=`, so a swap busts unfurl caches. */
  readonly rendererVersion: PreviewRendererVersion;
}

/** Build canonical share-card metadata for `/d/<ref>` and `/d/<ref>/share`. */
export const buildShareCard = (
  ctx: Pick<Ctx, "baseUrl">,
  draft: Doc,
  options: BuildShareCardOptions,
): ShareCard.ShareCard => {
  const draftId = String(draft["draftId"]);
  const base = ctx.baseUrl.replace(/\/+$/, "");
  const refForUrl = str(draft["slug"]) || draftId;
  const root = `${base}/d/${refForUrl}`;
  const idRoot = `${base}/d/${draftId}`;
  const imageUrl = `${idRoot}/v/${options.version}/preview.png?card=${options.rendererVersion}`;
  const suffix = options.multiPage ? "/" : "";
  const url = options.shareRoute
    ? options.versioned
      ? `${idRoot}/v/${options.version}/share`
      : `${root}/share`
    : options.versioned
      ? `${idRoot}/v/${options.version}${suffix}`
      : `${root}${suffix}`;
  const description = str(draft["description"])?.trim();
  return {
    title: options.title,
    url,
    imageUrl,
    ...(description !== undefined && description !== "" ? { description } : {}),
  };
};

/** `serve_viewer`: one draft page. */
export const serveViewer = (
  ctx: Ctx,
  route: DraftRoute,
  path: string,
  query: string,
  headOnly: boolean,
): Effect.Effect<Reply, Early | StoreError> =>
  storage(
    Effect.gen(function* () {
      const { store } = ctx.shared;
      const redirectBase = ctx.listener.redirectViewBaseUrl;
      if (redirectBase) {
        return viewRedirect(redirectBase, path, query);
      }
      const gate = yield* gateDraft(ctx, route.ref, false);
      const page = yield* store.getPage(
        String(gate.draft["draftId"]),
        route.version ?? null,
        route.pagePath,
      );
      if (page === undefined) {
        return notFoundReply(ctx);
      }
      const { draft, version, doc, allowScripts, redirect, record } = page;
      const multiPage = isMultiPage(record);
      if (route.rawWithSlash && multiPage) {
        return draftRedirect(ctx, path.slice(0, -1), query);
      }
      if (route.pagePath === "" && route.parts.length === 0 && multiPage) {
        return draftRedirect(ctx, `${path}/`, query);
      }
      if (redirect === "slash") {
        return draftRedirect(ctx, `${path}/`, query);
      }
      if (doc === null) {
        return notFoundReply(ctx);
      }
      const { identity, source } = gate;
      const draftId = String(draft["draftId"]);
      const credentials = viewCredentials(
        ctx,
        identity,
        source,
        draftId,
        multiPage && !route.rawAlias,
      );
      if (identity !== undefined && !headOnly) {
        yield* auditView(ctx, identity, source, draftId, version, route.pagePath || "index.html");
      }
      const title =
        version === draft["latestVersionNumber"]
          ? String(draft["title"])
          : titleFromHtml(doc, str(record?.["filename"]));
      const bypassed = route.rawAlias || chromeBypassed(ctx);
      const chromeBar = bypassed
        ? undefined
        : yield* draftChromeInput(ctx, draft, identity, {
            title,
            version,
            versioned: route.version !== undefined,
          });
      const shareCard =
        !bypassed && route.pagePath === ""
          ? buildShareCard(ctx, draft, {
              title,
              version,
              versioned: route.version !== undefined,
              multiPage,
              shareRoute: false,
              rendererVersion: ctx.shared.config.previewRenderer,
            })
          : undefined;
      return document(doc, {
        draftId,
        version,
        allowInlineScripts: allowScripts,
        cookies: credentials.cookies,
        viewToken: credentials.viewToken,
        chromeBar,
        toc: !bypassed,
        shareCard,
        contentSha256: page.contentSha256,
      });
    }),
  );

/** `serve_preview`: the `/share` page and `preview.png` of a draft. */
export const servePreview = (
  ctx: Ctx,
  match: { readonly ref: string; readonly version: string | undefined; readonly kind: string },
  headOnly: boolean,
): Effect.Effect<Reply, Early | StoreError> =>
  storage(
    Effect.gen(function* () {
      const { store } = ctx.shared;
      if (ctx.listener.redirectViewBaseUrl) {
        return viewRedirect(ctx.listener.redirectViewBaseUrl, ctx.routePath, ctx.query);
      }
      const requested = match.version === undefined ? null : Number.parseInt(match.version, 10);
      const gate = yield* gateDraft(ctx, match.ref, false);
      const page = yield* store.getPage(String(gate.draft["draftId"]), requested, "");
      if (page === undefined || page.doc === null) {
        return notFoundReply(ctx);
      }
      if (match.kind === "share" && ctx.routePath.endsWith("/")) {
        return draftRedirect(ctx, ctx.routePath.slice(0, -1), ctx.query);
      }
      const { draft, version, doc, allowScripts } = page;
      const { identity, source } = gate;
      const draftId = String(draft["draftId"]);
      if (identity !== undefined && !headOnly) {
        yield* auditView(ctx, identity, source, draftId, version, match.kind);
      }
      const record = page.record ?? {};
      const isLatest = version === draft["latestVersionNumber"];
      const title = isLatest ? String(draft["title"]) : titleFromHtml(doc, str(record["filename"]));
      if (match.kind === "preview.png") {
        // The draft description belongs to the latest version only, like the draft title. Neither
        // the workspace nor the visibility ever reaches a card.
        const subtitle = isLatest ? str(draft["description"])?.trim() : undefined;
        const raw = yield* ctx.shared.previewCard.render({
          title,
          host: urlHostname(ctx.baseUrl) ?? "Pressbed",
          subtitle,
          versionLabel: `v${version}`,
        });
        return {
          status: 200,
          headers: [
            ["Content-Type", "image/png"],
            ["Content-Length", String(raw.length)],
            PRIVATE_NO_STORE,
            SHARE_CARD_VARY,
            ["X-Content-Type-Options", "nosniff"],
            ["Referrer-Policy", "no-referrer"],
            ["Content-Security-Policy", "default-src 'none'"],
            ...Brand.draftResponseHeaders(draftId, version),
          ],
          body: raw,
        };
      }
      const multiPage = isMultiPage(record);
      const credentials = viewCredentials(ctx, identity, source, draftId, multiPage);
      const bypassed = chromeBypassed(ctx);
      const chromeBar = bypassed
        ? undefined
        : yield* draftChromeInput(ctx, draft, identity, {
            title,
            version,
            versioned: match.version !== undefined,
          });
      const shareCard = buildShareCard(ctx, draft, {
        title,
        version,
        versioned: match.version !== undefined,
        multiPage,
        shareRoute: true,
        rendererVersion: ctx.shared.config.previewRenderer,
      });
      return document(doc, {
        draftId,
        version,
        allowInlineScripts: allowScripts,
        cookies: credentials.cookies,
        viewToken: credentials.viewToken,
        chromeBar,
        toc: !bypassed,
        shareCard,
        contentSha256: page.contentSha256,
      });
    }),
  );

/** `serve_source`: the source JSON of a draft. */
export const serveSource = (ctx: Ctx, ref: string): Effect.Effect<Reply, Early | StoreError> =>
  storage(
    Effect.gen(function* () {
      const { store, rateLimiter, config } = ctx.shared;
      const wait = yield* rateLimiter.allow(`source-ip:${ctx.sourceIp}`, config.uploadIpLimit);
      if (wait > 0) {
        return rateLimited(wait);
      }
      if (ctx.header("Authorization") && (yield* apiIdentity(ctx)) === undefined) {
        return unauthorized();
      }
      const { identity, draft } = yield* gateDraft(ctx, ref, true);
      const accountId = identity === undefined ? null : String(identity["accountId"]);
      const source = yield* store.getSource(String(draft["draftId"]), accountId);
      if (source === undefined) {
        return jsonError(404, "Draft not found.");
      }
      if (identity !== undefined) {
        yield* auditEvent(ctx, "draft.source", identity, "draft", String(source["draftId"]));
      }
      return json(200, source);
    }),
  );
