/**
 * Reply builders: each one matches a `send_*` method of `tailplan_server.Handler`, header for
 * header and in the same order.
 */
import { Brand, HtmlRewriters, HtmlValidator, ShareCard } from "@pressbed/core";
import { createHash, randomBytes } from "node:crypto";
import { SAFE_QUERY_RE } from "./security.ts";
import type { Effect } from "effect";
import { bytes, empty, stop } from "./context.ts";
import type { Ctx, Early, Header, Reply } from "./context.ts";
import { parseQs, quote } from "@pressbed/themes/pyurl";
import { dumps } from "@pressbed/ui/pyjson";
import { acceptsGzip, gzipOnce, isCompressible } from "./gzip.ts";

const NO_STORE: Header = ["Cache-Control", "no-store"];
export const PRIVATE_NO_STORE: Header = ["Cache-Control", "private, no-store"];
export const SHARE_CARD_VARY: Header = ["Vary", "Cookie, Authorization, Tailscale-User-Login"];

export const sha256Text = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** Path part of a URL (`urlparse(url).path`), for the base-URL prefix. */
export const urlPath = (url: string): string => {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/.exec(url);
  return match === null ? "" : (match[1] ?? "");
};

/** The scheme in lowercase, like `urlparse(url).scheme`. */
export const urlScheme = (url: string): string =>
  /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase() ?? "";

/** `scheme://netloc` of a URL (`urlparse`), for the CSRF origin check. */
export const urlOrigin = (url: string): string => {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(url);
  return match === null ? "" : `${(match[1] ?? "").toLowerCase()}://${match[2]}`;
};

/** `urlparse(url).hostname`: lowercase host, no port or brackets. */
export const urlHostname = (url: string): string | undefined => {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^/?#@]*@)?(\[[^\]]*\]|[^/?#:]*)/.exec(url);
  const host = match?.[1];
  if (host === undefined || host === "") {
    return undefined;
  }
  return host.replace(/^\[|\]$/g, "").toLowerCase();
};

/** The base-URL path prefix, without a trailing slash. */
export const prefixOf = (baseUrl: string): string => urlPath(baseUrl).replace(/\/+$/, "");

/** `{key: values[-1]}` of parsed query or form fields. */
export const lastValues = (
  fields: Readonly<Record<string, ReadonlyArray<string>>>,
): Record<string, string> =>
  Object.fromEntries(Object.entries(fields).map(([key, values]) => [key, values.at(-1) ?? ""]));

/** The last value of every field of a query string. */
export const queryValues = (query: string): Record<string, string> => lastValues(parseQs(query));

/** A whole number from a query value, clamped to `[min, max]`; `fallback` when it is not one. */
export const pageNumber = (
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number => {
  const parsed = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.trunc(parsed))) : fallback;
};

/**
 * The window of a list query. `offset` wins when it is present; else `page` (one-indexed) gives
 * `(page - 1) * limit`, so `?page=3&limit=24` skips 48 drafts.
 */
export const pageWindow = (
  query: Readonly<Record<string, string | undefined>>,
  fallbackLimit: number,
  maxLimit: number,
): { readonly limit: number; readonly offset: number } => {
  const limit = pageNumber(query["limit"], fallbackLimit, 1, maxLimit);
  const offset =
    query["offset"] === undefined && query["page"] !== undefined
      ? (pageNumber(query["page"], 1, 1, Number.MAX_SAFE_INTEGER) - 1) * limit
      : pageNumber(query["offset"], 0, 0, Number.MAX_SAFE_INTEGER);
  return { limit, offset: Math.min(offset, Number.MAX_SAFE_INTEGER) };
};

const setCookies = (cookie: string | ReadonlyArray<string> | undefined): ReadonlyArray<Header> =>
  (cookie === undefined ? [] : typeof cookie === "string" ? [cookie] : cookie).map(
    (value): Header => ["Set-Cookie", value],
  );

export const json = (
  status: number,
  payload: unknown,
  headers: ReadonlyArray<Header> = [],
): Reply => {
  const body = bytes(dumps(payload));
  return {
    status,
    headers: [
      ["Content-Type", "application/json; charset=utf-8"],
      NO_STORE,
      ["X-Content-Type-Options", "nosniff"],
      ["Content-Length", String(body.length)],
      ...headers,
    ],
    body,
  };
};

export interface HtmlOptions {
  readonly web?: boolean;
  readonly cookie?: string | ReadonlyArray<string> | undefined;
  readonly scriptNonce?: string | undefined;
  /** The origin a management page may frame: the site origin of the live site preview. */
  readonly frameSrc?: string | undefined;
}

/** An HTML page. A management page with `scriptNonce` can run only its nonced scripts. */
export const html = (status: number, body: string, options: HtmlOptions = {}): Reply => {
  const raw = bytes(body);
  const web = options.web === true;
  const formPolicy = web ? "'self'" : "'none'";
  const fontPolicy = web ? "font-src 'self'; " : "";
  // The viewer plays and shows this origin's own bytes; a framed site sits on its own origin.
  const imgPolicy = web ? "'self' https: data:" : "https: data:";
  const mediaPolicy = web ? "media-src 'self'; " : "";
  const frameOrigin = web ? options.frameSrc : undefined;
  const framePolicy =
    frameOrigin === undefined || frameOrigin === "" ? "" : `frame-src ${frameOrigin}; `;
  const scriptPolicy =
    web && options.scriptNonce
      ? // The page probes the site origin it frames, to tell a live site from a refused connection.
        `script-src 'nonce-${options.scriptNonce}'; connect-src 'self'${
          frameOrigin === undefined || frameOrigin === "" ? "" : ` ${frameOrigin}`
        }; `
      : "script-src 'none'; ";
  return {
    status,
    headers: [
      ["Content-Type", "text/html; charset=utf-8"],
      NO_STORE,
      ["X-Content-Type-Options", "nosniff"],
      [
        "Content-Security-Policy",
        `default-src 'none'; ${scriptPolicy}style-src 'unsafe-inline'; img-src ${imgPolicy}; ` +
          `${mediaPolicy}${framePolicy}${fontPolicy}base-uri 'none'; frame-ancestors 'none'; ` +
          `form-action ${formPolicy}`,
      ],
      ["Referrer-Policy", web ? "same-origin" : "no-referrer"],
      ["X-Frame-Options", "DENY"],
      ...setCookies(options.cookie),
      ["Content-Length", String(raw.length)],
    ],
    body: raw,
  };
};

/**
 * A hashed static asset: immutable, with its own locked-down CSP. A text asset (JS, CSS, SVG) goes
 * out gzipped when `acceptEncoding` accepts gzip; otherwise the body is sent byte for byte.
 */
export const asset = (
  body: Uint8Array,
  contentType: string,
  etag: string,
  acceptEncoding?: string | undefined,
): Reply => {
  const compressible = isCompressible(contentType);
  const gzip = compressible && acceptsGzip(acceptEncoding);
  const sent = gzip ? gzipOnce(body) : body;
  const headers: Array<Header> = [
    ["Content-Type", contentType],
    ["Cache-Control", "public, max-age=31536000, immutable"],
    ["X-Content-Type-Options", "nosniff"],
    ["Content-Security-Policy", "default-src 'none'"],
    ["ETag", gzip && etag.endsWith('"') ? `${etag.slice(0, -1)}-gzip"` : etag],
  ];
  if (compressible) headers.push(["Vary", "Accept-Encoding"]);
  if (gzip) headers.push(["Content-Encoding", "gzip"]);
  headers.push(["Content-Length", String(sent.length)]);
  return { status: 200, headers, body: sent };
};

/** True when an `If-None-Match` header names `etag` (a weak tag matches too) or `*`. */
export const matchesEtag = (header: string | undefined, etag: string): boolean =>
  header !== undefined &&
  header
    .split(",")
    .map((item) => item.trim().replace(/^W\//u, ""))
    .some((item) => item === "*" || item === etag);

/**
 * The `304` for a hashed static asset the client already holds: its `If-None-Match` names the
 * plain or the gzip ETag. The reply has no body and no compression work. Otherwise `undefined`.
 */
export const assetNotModified = (
  contentType: string,
  etag: string,
  ifNoneMatch: string | undefined,
): Reply | undefined => {
  const compressible = isCompressible(contentType);
  const gzipTag = compressible && etag.endsWith('"') ? `${etag.slice(0, -1)}-gzip"` : undefined;
  const held =
    matchesEtag(ifNoneMatch, etag) || (gzipTag !== undefined && matchesEtag(ifNoneMatch, gzipTag));
  if (!held) {
    return undefined;
  }
  const headers: Array<Header> = [
    ["Cache-Control", "public, max-age=31536000, immutable"],
    [
      "ETag",
      ifNoneMatch !== undefined && gzipTag !== undefined && matchesEtag(ifNoneMatch, gzipTag)
        ? gzipTag
        : etag,
    ],
  ];
  if (compressible) headers.push(["Vary", "Accept-Encoding"]);
  return { status: 304, headers };
};

/** `redirect()`: a 303 to `baseUrl + path`, with optional cookies. */
export const redirect = (
  ctx: Pick<Ctx, "baseUrl">,
  path: string,
  cookie?: string | ReadonlyArray<string>,
): Reply =>
  empty(303, [
    ["Location", ctx.baseUrl.replace(/\/+$/, "") + path],
    NO_STORE,
    ["Content-Length", "0"],
    ...setCookies(cookie),
  ]);

const withQuery = (location: string, query: string): string =>
  query !== "" && SAFE_QUERY_RE.test(query) ? `${location}?${query}` : location;

const locate = (status: number, location: string): Reply =>
  empty(status, [["Location", location], NO_STORE, ["Content-Length", "0"]]);

/** `send_draft_redirect`: a 302 inside this server. */
export const draftRedirect = (ctx: Pick<Ctx, "baseUrl">, targetPath: string, query: string) =>
  locate(302, withQuery(prefixOf(ctx.baseUrl) + targetPath, query));

/** `send_view_redirect`: a 308 to the view base URL. */
export const viewRedirect = (redirectBase: string, path: string, query: string): Reply =>
  locate(308, withQuery(`${redirectBase}${path}`, query));

/** `send_sign_in_redirect`: a 302 to sign-in, returning to `relativeTarget`. */
export const signInRedirect = (ctx: Pick<Ctx, "baseUrl">, relativeTarget: string): Reply =>
  locate(302, `${ctx.baseUrl.replace(/\/+$/, "")}/auth/sign-in?next=${quote(relativeTarget, "/")}`);

/** The `{ok: false, error}` JSON reply. */
export const jsonError = (status: number, error: string, headers?: ReadonlyArray<Header>): Reply =>
  json(status, { ok: false, error }, headers);

/** End the route with the `{ok: false, error}` JSON reply. */
export const failJson = (status: number, error: string): Effect.Effect<never, Early> =>
  stop(jsonError(status, error));

export const rateLimited = (wait: number): Reply =>
  jsonError(429, "Rate limit exceeded.", [["Retry-After", String(wait)]]);

export const storageUnavailable = (): Reply => jsonError(503, "Storage unavailable.");

export const unauthorized = (): Reply => jsonError(401, "Missing or invalid API token.");

export interface DocumentOptions {
  readonly headOnly?: boolean;
  readonly draftId?: string;
  readonly version?: number;
  readonly allowInlineScripts?: boolean;
  readonly cookies?: ReadonlyArray<string>;
  readonly viewToken?: string | undefined;
  readonly chrome?: string | undefined;
  readonly chromeBar?: HtmlRewriters.ChromeBarInput | undefined;
  readonly toc?: boolean | undefined;
  readonly shareCard?: ShareCard.ShareCard | undefined;
  /** The stored SHA-256 of `body`, already checked on read. Absent: hash the body. */
  readonly contentSha256?: string | undefined;
}

/** `send_document`: a stored draft page with share-card tags, view tokens and the optional top bar / TOC. */
export const document = (body: string, options: DocumentOptions): Reply => {
  // Use the stored hash of the bytes before metadata, view-token, or top-bar/TOC injection.
  const contentSha256 = options.contentSha256 ?? sha256Text(body);
  let served = options.shareCard ? ShareCard.injectShareCard(body, options.shareCard) : body;
  // Add view tokens before the top bar / TOC, so no chrome link gets a `tv` token.
  served = options.viewToken ? HtmlRewriters.addViewTokens(served, options.viewToken) : served;
  const allowInlineScripts = options.allowInlineScripts === true;
  let chromeHeader: string | undefined;
  let cspScriptNonce: string | undefined;

  if (options.chromeBar !== undefined || options.toc === true) {
    const nonce = allowInlineScripts ? undefined : randomBytes(16).toString("base64url");
    const injected = HtmlRewriters.injectDocumentChromeAndToc(served, {
      bar: options.chromeBar,
      toc: options.toc === true,
      includeScript: true,
      scriptNonce: nonce,
    });
    served = injected.html;
    chromeHeader = injected.chromeApplied ? "bar" : undefined;
    if (injected.scriptInjected && !allowInlineScripts && nonce !== undefined) {
      cspScriptNonce = nonce;
    }
  } else if (options.chrome) {
    const withBar = HtmlRewriters.injectChromeBar(served, options.chrome);
    if (withBar !== undefined) {
      served = withBar;
      chromeHeader = "bar";
    }
  }
  const raw = bytes(served);
  return {
    status: 200,
    headers: [
      ["Content-Type", "text/html; charset=utf-8"],
      options.shareCard !== undefined ? PRIVATE_NO_STORE : NO_STORE,
      ...(options.shareCard !== undefined ? [SHARE_CARD_VARY] : []),
      ["X-Content-Type-Options", "nosniff"],
      ["Referrer-Policy", "no-referrer"],
      ["X-Frame-Options", "DENY"],
      ...Brand.draftResponseHeaders(options.draftId ?? "", options.version ?? 1, {
        contentSha256,
        ...(chromeHeader ? { chrome: chromeHeader } : {}),
      }),
      [
        "Content-Security-Policy",
        HtmlValidator.draftContentSecurityPolicy(
          allowInlineScripts,
          cspScriptNonce !== undefined ? { scriptNonce: cspScriptNonce } : undefined,
        ),
      ],
      ...(options.cookies ?? []).map((value): Header => ["Set-Cookie", value]),
      ["Content-Length", String(raw.length)],
    ],
    body: raw,
  };
};
