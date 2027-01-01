/**
 * The site listener: the third, cookie-less listener that serves active sites.
 *
 * A site draft holds many files. Its browser URL is `<site base>/s/<token>/<path>`. The token is a
 * signed capability for one draft version, so a page in it needs no cookie and no sign-in, and the
 * listener never reads or sets a cookie.
 *
 * Allowlist: `/s/<token>/*`, a bare `/s/<ref>/*` (a redirect or a refusal, never bytes) and
 * `/healthz`. Every other path is `404`, so the control routes are not reachable here.
 *
 * In `opaque` mode every asset answers with `Content-Security-Policy: sandbox` and no
 * `allow-same-origin`. The browser then gives the page a unique, opaque origin, so a script in it
 * cannot read the origin's storage or send credentials. CORS is `*` without credentials, so the
 * page can still load its own modules. In `separate-host` mode the site has its own hostname and
 * the sandbox directive is left out.
 */
import { Clock, Effect, Option } from "effect";
import { blobKey } from "../store/blob-store.ts";
import type { ByteRange } from "../store/blob-store.ts";
import { draftKind } from "../store/drafts.ts";
import type { StoreError } from "../store/errors.ts";
import { draftRole, draftWorkspace } from "../store/rbac.ts";
import { DEFAULT_SITE_ENTRY, siteTypeOf } from "../store/sites.ts";
import { asString, truthy } from "../store/util.ts";
import type { Doc } from "../store/util.ts";
import { bytes } from "./context.ts";
import type { Ctx, Header, Reply } from "./context.ts";
import { parseRange } from "./range.ts";
import { readSigned, signedValue } from "./security.ts";
import { dispatchArtifactSite, isArtifactSitePath } from "./artifact-site.ts";
import { artifactRowOf } from "./frame-lease.ts";
import type { ArtifactRow } from "./frame-lease.ts";
import { nowSeconds, purposeKey, wantsHtml } from "./session.ts";

/** How long a minted site link lives, unless the draft expires sooner. */
export const SITE_TOKEN_TTL_SECONDS = 7200;

export const SITE_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-pointer-lock allow-modals";

const BARE_REF_RE = /^[A-Za-z0-9-]{2,40}$/u;
const SITE_ROUTE_RE = /^\/s\/([^/]+)(\/.*)?$/u;

// --- Tokens -------------------------------------------------------------------------------------

export interface SiteGrant {
  readonly draftId: string;
  readonly version: number;
  /**
   * The `revocation_epoch` of the draft when the token was minted. A token without it comes from a
   * link that was minted where the epoch is not at hand; the live checks at serve time still run.
   */
  readonly rev?: number | undefined;
}

/** Mint a link token for one draft version. `exp` is Unix seconds. */
export const mintSiteToken = (
  ctx: Ctx,
  draftId: string,
  version: number,
  exp: number,
  rev?: number,
): string =>
  // `expires` is the field every signed value carries; `exp` is the documented claim.
  signedValue(
    {
      d: draftId,
      v: version,
      exp,
      expires: exp,
      ...(rev === undefined ? {} : { rev }),
    },
    purposeKey(ctx, "site"),
  );

/** The draft and version a token names, or `undefined` for a forged, malformed or expired token. */
export const readSiteToken = (ctx: Ctx, token: string): SiteGrant | undefined => {
  const payload = readSigned(token, purposeKey(ctx, "site"));
  if (payload === undefined) {
    return undefined;
  }
  const { d, v, exp, expires, rev } = payload;
  const revOk = rev === undefined || (typeof rev === "number" && Number.isInteger(rev) && rev >= 0);
  return typeof d === "string" &&
    typeof v === "number" &&
    Number.isInteger(v) &&
    v >= 1 &&
    typeof exp === "number" &&
    exp === expires &&
    revOk
    ? { draftId: d, version: v, rev: typeof rev === "number" ? rev : undefined }
    : undefined;
};

/**
 * True when `/s/` may serve the draft: a site, not an artifact, not trashed, and (when the token
 * names an epoch) not changed by a revoking edit since the link was minted. An artifact is served
 * only through a frame lease, so a plain site link to it is always a refusal.
 */
const siteServable = (row: ArtifactRow | undefined, rev: number | undefined): boolean =>
  row !== undefined &&
  row.artifactType === null &&
  row.trashedAt === null &&
  (rev === undefined || rev === row.revocationEpoch);

const latestVersion = (draft: Doc): number => {
  const value = draft["latestVersionNumber"];
  return typeof value === "number" && Number.isInteger(value) ? value : 1;
};

const expirySeconds = (draft: Doc): number | undefined => {
  const text = asString(draft["expiresAt"]);
  const parsed = text === undefined ? Number.NaN : Date.parse(text);
  return Number.isNaN(parsed) ? undefined : Math.floor(parsed / 1000);
};

/**
 * A fresh link to the latest version of a site draft, or `undefined` when no site base URL is
 * set, the draft has already expired, or the draft is an artifact or in the trash. The link names
 * the draft's `revocation_epoch`, so a later revoking edit kills it.
 */
export const siteLinkOf = (
  ctx: Ctx,
  draft: Doc,
): Effect.Effect<
  { readonly siteUrl: string; readonly expiresAt: string } | undefined,
  StoreError
> =>
  Effect.gen(function* () {
    const base = ctx.shared.config.siteBaseUrl;
    const auth = ctx.shared.config.auth;
    if (base === undefined || auth.policy.privateWorkspace(draftWorkspace(draft, auth))) {
      return undefined;
    }
    const now = nowSeconds();
    const draftExpiry = expirySeconds(draft);
    const exp = Math.min(now + SITE_TOKEN_TTL_SECONDS, draftExpiry ?? Number.MAX_SAFE_INTEGER);
    if (exp <= now) {
      return undefined;
    }
    const draftId = String(draft["draftId"]);
    const row = yield* artifactRowOf(ctx, draftId);
    if (row === undefined || row.artifactType !== null || row.trashedAt !== null) {
      return undefined;
    }
    const token = mintSiteToken(ctx, draftId, latestVersion(draft), exp, row.revocationEpoch);
    return {
      siteUrl: `${base.replace(/\/+$/u, "")}/s/${token}/`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  });

// --- Replies ------------------------------------------------------------------------------------

const OPAQUE_HEADERS: ReadonlyArray<Header> = [
  ["Content-Security-Policy", SITE_SANDBOX_CSP],
  ["Access-Control-Allow-Origin", "*"],
  ["Vary", "Origin"],
];

/** What every site reply carries: no cookie, no referrer, no sniffing, plus opaque sandbox headers on `/s/<token>/*`. */
export const siteReply = (reply: Reply, opaqueToken = false): Reply => {
  const kept = reply.headers.filter(([name]) => {
    const lower = name.toLowerCase();
    return lower !== "set-cookie" && lower !== "referrer-policy";
  });
  const seen = new Set(kept.map(([name]) => name.toLowerCase()));
  const extra: Array<Header> = [["Referrer-Policy", "no-referrer"]];
  if (!seen.has("x-content-type-options")) {
    extra.push(["X-Content-Type-Options", "nosniff"]);
  }
  if (opaqueToken) {
    for (const header of OPAQUE_HEADERS) {
      if (!seen.has(header[0].toLowerCase())) {
        extra.push(header);
      }
    }
  }
  return { ...reply, headers: [...kept, ...extra] };
};

const plain = (status: number, text: string, extra: ReadonlyArray<Header> = []): Reply => {
  const body = bytes(`${text}\n`);
  return {
    status,
    headers: [
      ["Content-Type", "text/plain; charset=utf-8"],
      ["Cache-Control", "no-store"],
      ["Content-Length", String(body.length)],
      ...extra,
    ],
    body,
  };
};

const redirectTo = (location: string): Reply => ({
  status: 302,
  headers: [
    ["Location", location],
    ["Cache-Control", "no-store"],
    ["Content-Length", "0"],
  ],
});

/** A path after `/s/<token>`: percent-decoded once, and refused if it can climb out or is odd. */
const decodeOnce = Option.liftThrowable(decodeURIComponent);

const decodeRest = (rest: string): string | undefined => {
  const decoded = Option.getOrUndefined(decodeOnce(rest));
  if (decoded === undefined) {
    return undefined;
  }
  const bad =
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    rest.includes("\\") ||
    decoded.split("/").some((part) => part === ".." || part === ".");
  return bad ? undefined : decoded;
};

// --- Assets -------------------------------------------------------------------------------------

const live = (draft: Doc | undefined): Effect.Effect<boolean> =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    if (draft === undefined || draftKind(draft) !== "site" || truthy(draft["disabledAt"])) {
      return false;
    }
    const expiry = expirySeconds(draft);
    return expiry === undefined || expiry * 1000 > now;
  });

const assetHeaders = (ctx: Ctx, type: string, etag: string): Array<Header> => {
  const opaque = (ctx.listener.siteSandboxMode ?? "opaque") === "opaque";
  return [
    ["Content-Type", type],
    ["X-Content-Type-Options", "nosniff"],
    ["Accept-Ranges", "bytes"],
    ["ETag", etag],
    ["Cache-Control", "private, no-cache"],
    ...(opaque
      ? ([
          ["Content-Security-Policy", SITE_SANDBOX_CSP],
          ["Access-Control-Allow-Origin", "*"],
          ["Vary", "Origin"],
        ] as const)
      : []),
  ];
};

const LIVE_SITE_CACHE_SIZE = 256;
const SITE_ASSET_CACHE_SIZE = 1024;

interface SiteLookups {
  generation: number;
  readonly sites: Map<string, Doc | undefined>;
  readonly assets: Map<string, SiteAssetRow | undefined>;
}

type Store = Ctx["shared"]["store"];
type SiteAssetRow = Effect.Success<ReturnType<Store["siteAsset"]>>;

const lookups = new WeakMap<Store, SiteLookups>();

/** The lookup caches of one store. Any catalog write empties both, so no stale site is served. */
const lookupsOf = (store: Store): SiteLookups => {
  const found = lookups.get(store);
  if (found === undefined) {
    const created: SiteLookups = {
      generation: store.catalogGeneration,
      sites: new Map(),
      assets: new Map(),
    };
    lookups.set(store, created);
    return created;
  }
  if (found.generation !== store.catalogGeneration) {
    found.generation = store.catalogGeneration;
    found.sites.clear();
    found.assets.clear();
  }
  return found;
};

/** A bounded LRU read-through: errors are never cached, and a write mid-lookup skips the store. */
const remember = <A, E>(
  store: Store,
  pick: (all: SiteLookups) => Map<string, A>,
  limit: number,
  key: string,
  load: Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    const state = lookupsOf(store);
    const cache = pick(state);
    if (cache.has(key)) {
      const hit = cache.get(key) as A;
      cache.delete(key);
      cache.set(key, hit);
      return Effect.succeed(hit);
    }
    const generation = state.generation;
    return Effect.map(load, (value) => {
      if (store.catalogGeneration === generation) {
        cache.set(key, value);
        if (cache.size > limit) {
          const oldest = cache.keys().next();
          if (oldest.done !== true) {
            cache.delete(oldest.value);
          }
        }
      }
      return value;
    });
  });

const serveToken = (ctx: Ctx, token: string, rest: string): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const grant = readSiteToken(ctx, token);
    if (grant === undefined) {
      return plain(404, "Not found.");
    }
    if (rest === "") {
      return redirectTo(`/s/${token}/${ctx.query === "" ? "" : `?${ctx.query}`}`);
    }
    const decoded = decodeRest(rest);
    if (decoded === undefined) {
      return plain(400, "Bad path.");
    }
    const draft = yield* remember(
      store,
      (all) => all.sites,
      LIVE_SITE_CACHE_SIZE,
      grant.draftId,
      store.liveSite(grant.draftId),
    );
    if (!(yield* live(draft)) || draft === undefined || latestVersion(draft) !== grant.version) {
      return plain(404, "Not found.");
    }
    const auth = ctx.shared.config.auth;
    if (
      auth.policy.privateWorkspace(draftWorkspace(draft, auth)) ||
      !siteServable(yield* artifactRowOf(ctx, grant.draftId), grant.rev)
    ) {
      return plain(404, "Not found.");
    }
    const entry = asString(draft["entry"]) ?? DEFAULT_SITE_ENTRY;
    const relative = decoded.slice(1);
    const wanted =
      relative === "" ? entry : relative.endsWith("/") ? `${relative}index.html` : relative;
    const found = yield* remember(
      store,
      (all) => all.assets,
      SITE_ASSET_CACHE_SIZE,
      `${grant.draftId}\n${grant.version}\n${wanted}`,
      store.siteAsset(grant.draftId, grant.version, wanted),
    );
    if (found === undefined) {
      return plain(404, "Not found.");
    }
    const key = blobKey(found.sha256);
    const stored = yield* store.blobs.head(key);
    if (stored === undefined) {
      return plain(404, "Not found.");
    }
    const size = stored.size;
    const etag = `"${found.sha256}"`;
    const type = found.mimeType ?? siteTypeOf(wanted) ?? "application/octet-stream";
    const base = assetHeaders(ctx, type, etag);
    const match = ctx.header("If-None-Match");
    if (match !== undefined && match.split(",").some((item) => item.trim() === etag)) {
      return { status: 304, headers: base };
    }
    const ifRange = ctx.header("If-Range");
    const ask =
      ifRange !== undefined && ifRange !== etag
        ? ({ kind: "none" } as const)
        : parseRange(ctx.header("Range"), size);
    if (ask.kind === "unsatisfiable") {
      return {
        status: 416,
        headers: [...base, ["Content-Range", `bytes */${size}`], ["Content-Length", "0"]],
        body: new Uint8Array(),
      };
    }
    const range: ByteRange | undefined =
      ask.kind === "range" ? { start: ask.start, end: ask.end } : undefined;
    const length = range === undefined ? size : range.end - range.start + 1;
    const headers: Array<Header> = [...base];
    if (range !== undefined) {
      headers.push(["Content-Range", `bytes ${range.start}-${range.end}/${size}`]);
    }
    headers.push(["Content-Length", String(length)]);
    const status = range === undefined ? 200 : 206;
    if (ctx.isHead || length === 0) {
      return { status, headers, body: new Uint8Array() };
    }
    const stream = yield* store.blobs.getStream(key, range);
    return stream === undefined ? plain(404, "Not found.") : { status, headers, stream };
  });

// --- Bare refs ----------------------------------------------------------------------------------

/**
 * `/s/<ref>/...`: a draft id or slug, no token. It never serves bytes. A reader who may open the
 * draft gets a redirect to a token link; anyone else gets a refusal, or a hop to the control page
 * when a browser asked for HTML and the control base URL is known. A missing draft answers like a
 * private one, so a probe learns nothing.
 */
const serveBareRef = (ctx: Ctx, ref: string, rest: string): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const draft = yield* store.resolveDraft(ref.toLowerCase());
    let allowed = false;
    let rev: number | undefined;
    if (draft !== undefined && !truthy(draft["deletedAt"]) && (yield* live(draft))) {
      // An artifact or a trashed draft is never opened by a bare ref; it answers like a private one.
      const row = yield* artifactRowOf(ctx, String(draft["draftId"]));
      rev = row?.revocationEpoch;
      // Never authorize ambient Tailscale identity on the site listener: in separate-host mode
      // every site shares this origin, so a script could fetch `/s/<private-slug>/` and steal a
      // freshly minted token. Private/restricted sites bounce to the control origin instead.
      allowed = siteServable(row, undefined) && draftRole(null, draft, [], config.auth) !== null;
    }
    if (allowed && draft !== undefined) {
      const now = nowSeconds();
      const exp = Math.min(
        now + SITE_TOKEN_TTL_SECONDS,
        expirySeconds(draft) ?? Number.MAX_SAFE_INTEGER,
      );
      const token = mintSiteToken(ctx, String(draft["draftId"]), latestVersion(draft), exp, rev);
      return redirectTo(
        `/s/${token}${rest === "" ? "/" : rest}${ctx.query === "" ? "" : `?${ctx.query}`}`,
      );
    }
    const control = ctx.listener.controlBaseUrl;
    if (control !== undefined && wantsHtml(ctx) && ctx.header("Authorization") === undefined) {
      return redirectTo(`${control.replace(/\/+$/u, "")}/f/${encodeURIComponent(ref)}`);
    }
    return plain(403, "Forbidden.");
  });

// --- Dispatch -----------------------------------------------------------------------------------

const preflight = (): Reply => ({
  status: 204,
  headers: [
    ["Access-Control-Allow-Origin", "*"],
    ["Access-Control-Allow-Methods", "GET, HEAD, OPTIONS"],
    ["Access-Control-Allow-Headers", "Range, If-None-Match, If-Range"],
    ["Access-Control-Max-Age", "600"],
    ["Vary", "Origin"],
    ["Content-Length", "0"],
  ],
});

/** Answer one request on the site listener. Never fails: every failure becomes a reply. */
export const dispatchSite = (ctx: Ctx): Effect.Effect<Reply> => {
  // `/c/<lease>/*` and `/_/*` have their own headers, errors and finalizer, so they never reach the
  // `/s/` code below and never go through `siteReply(reply, true)`.
  if (isArtifactSitePath(ctx.path)) {
    return dispatchArtifactSite(ctx);
  }
  const route = Effect.gen(function* () {
    if (ctx.method !== "GET" && ctx.method !== "HEAD" && ctx.method !== "OPTIONS") {
      return plain(405, "Method not allowed.", [["Allow", "GET, HEAD, OPTIONS"]]);
    }
    const path = ctx.path;
    if (path === "/healthz") {
      return plain(200, "ok");
    }
    const match = SITE_ROUTE_RE.exec(path);
    if (match === null) {
      return plain(404, "Not found.");
    }
    const segment = match[1] ?? "";
    const rest = match[2] ?? "";
    const isToken = segment.includes(".");
    if (ctx.method === "OPTIONS") {
      return isToken ? preflight() : plain(404, "Not found.");
    }
    if (isToken) {
      return yield* serveToken(ctx, segment, rest);
    }
    if (!BARE_REF_RE.test(segment)) {
      return plain(404, "Not found.");
    }
    return yield* serveBareRef(ctx, segment, rest);
  });
  const opaqueToken =
    (ctx.listener.siteSandboxMode ?? "opaque") === "opaque" &&
    (SITE_ROUTE_RE.exec(ctx.path)?.[1]?.includes(".") ?? false);
  return route.pipe(
    Effect.catch(() => Effect.succeed(plain(503, "Storage unavailable."))),
    Effect.catchDefect(() => Effect.succeed(plain(500, "Internal server error."))),
    Effect.map((reply) => siteReply(reply, opaqueToken)),
  );
};
