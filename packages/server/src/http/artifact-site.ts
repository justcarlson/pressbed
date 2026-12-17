/**
 * Artifact serving on the site listener: `/c/<leaseToken>/<path>` and `/_/*`.
 *
 * `/c/` serves the files of an artifact draft to a sandboxed frame that holds no cookie. A frame
 * lease (see `frame-lease.ts`) is the only credential, and it is checked again on every request.
 * `/_/` serves the fixed runtime files (`rt.js`, `shot.js`, the kit, the font, helper libraries and
 * the hashed editor bundles). It needs no lease and no site base URL.
 *
 * Every reply on both prefixes, error replies included, carries `Access-Control-Allow-Origin: *`,
 * `Cross-Origin-Resource-Policy: cross-origin` and `Referrer-Policy: no-referrer`, and never a
 * cookie or `X-Frame-Options`. The sandbox directive stays in every Content-Security-Policy, in
 * `opaque` and in `separate-host` mode alike.
 */
import { createHash } from "node:crypto";
import { Effect, Option } from "effect";
import { designEntryHtml } from "@pressbed/editors/design-page";
import { docEntryHtml } from "@pressbed/editors/doc-page";
import { sheetEntryHtml } from "@pressbed/editors/sheet-page";
import { slidesEntryHtml } from "@pressbed/editors/slides";
import { whiteboardEntryHtml } from "@pressbed/editors/whiteboard";
import {
  artifactAsset,
  artifactAssetsLoaded,
  classifyArtifact,
  typedBundlePath,
} from "../artifacts/registry.ts";
import type { ArtifactClass } from "../artifacts/registry.ts";
import { blobKey } from "../store/blob-store.ts";
import type { ByteRange } from "../store/blob-store.ts";
import type { StoreError } from "../store/errors.ts";
import { DEFAULT_SITE_ENTRY, siteTypeOf } from "../store/sites.ts";
import { asString } from "../store/util.ts";
import { bytes } from "./context.ts";
import type { Ctx, Header, Reply } from "./context.ts";
import { authorizeFrame } from "./frame-lease.ts";
import type { FrameMode } from "./frame-lease.ts";
import { parseRange } from "./range.ts";

const FRAME_ROUTE_RE = /^\/c\/([^/]+)(\/.*)?$/u;
const ALLOW = "GET, HEAD, OPTIONS";

/** True for a path that this module owns, so `dispatchSite` hands it over before `/s/`. */
export const isArtifactSitePath = (path: string): boolean =>
  path.startsWith("/c/") || path.startsWith("/_/");

// --- Content-Security-Policy ---------------------------------------------------------------------

/** Hosts that never go on any list: a runtime compiler and a font service that tracks readers. */
const EXCLUDED_CDN_HOSTS: ReadonlyArray<string> = [
  "cdn.tailwindcss.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
];

/**
 * Third-party origins that an interactive page may load from. The list is empty: no origin is
 * allowed until an operator names one. `PRESSBED_INTERACTIVE_CDN=allowlist` alone adds nothing.
 */
export const INTERACTIVE_CDN_ALLOWLIST: ReadonlyArray<string> = [];

export const cdnOriginsFor = (mode: "off" | "allowlist" | undefined): ReadonlyArray<string> =>
  mode === "allowlist"
    ? INTERACTIVE_CDN_ALLOWLIST.filter(
        (origin) => !EXCLUDED_CDN_HOSTS.some((host) => origin.includes(host)),
      )
    : [];

export interface ArtifactCspInput {
  /** The control origin: the only origin that may frame the artifact. */
  readonly shell: string;
  /** The site origin, without a trailing slash. */
  readonly site: string;
  readonly token: string;
  readonly artifactType: string;
  readonly mode: FrameMode;
  /** The hashed editor bundle path under `/_/` (`types/<type>.<hash>.js`), for a typed artifact. */
  readonly typedBundle?: string | undefined;
  readonly thirdParty?: ReadonlyArray<string> | undefined;
  /**
   * True when the file served is inert `project/*` content of an artifact that is not itself a
   * project: it gets the project lockdown, so user-supplied HTML cannot run script.
   */
  readonly inert?: boolean | undefined;
}

/** True for a path inside the `project/` folder of an artifact. */
const isProjectPath = (wanted: string): boolean =>
  wanted === "project" || wanted.startsWith("project/");

const DOC_FRAMES = "https://www.youtube-nocookie.com https://player.vimeo.com";

/** The Content-Security-Policy of one artifact response. The sandbox directive always comes first. */
export const artifactCsp = (input: ArtifactCspInput): string => {
  const { shell, site, token, artifactType, mode } = input;
  const cls: ArtifactClass = classifyArtifact(artifactType);
  if (cls === "project" || input.inert === true) {
    return `sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${shell}`;
  }
  // The trailing slash is part of the source: a path source without it matches that one URL only.
  const own = `${site}/c/${token}/`;
  const extra = input.thirdParty === undefined ? "" : input.thirdParty.map((o) => ` ${o}`).join("");
  const bundle = input.typedBundle === undefined ? "" : ` ${site}/_/${input.typedBundle}`;
  const scripts =
    cls === "typed"
      ? `script-src ${own} ${site}/_/rt.js ${site}/_/shot.js${bundle}`
      : `script-src 'unsafe-inline' ${own} ${site}/_/rt.js ${site}/_/shot.js ${site}/_/lib/${extra}`;
  const frames = artifactType === "doc" ? DOC_FRAMES : "'none'";
  const sandbox =
    mode === "preview"
      ? "sandbox allow-scripts"
      : "sandbox allow-scripts allow-forms allow-modals allow-downloads";
  const media = mode === "preview" ? "'none'" : `data: blob: ${own}`;
  return [
    sandbox,
    "default-src 'none'",
    scripts,
    `style-src 'unsafe-inline' ${own} ${site}/_/kit.css${cls === "page" ? extra : ""}`,
    `font-src data: ${own} ${site}/_/hanken.woff2`,
    `img-src data: blob: ${own}`,
    `media-src ${media}`,
    `connect-src ${own} ${site}/_/kit.css ${site}/_/hanken.woff2`,
    `frame-src ${frames}`,
    "form-action 'none'",
    `base-uri ${own}`,
    `frame-ancestors ${shell}`,
  ].join("; ");
};

// --- Replies -------------------------------------------------------------------------------------

const plain = (status: number, text: string, extra: ReadonlyArray<Header> = []): Reply => {
  const body = bytes(`${text}\n`);
  return {
    status,
    headers: [
      ["Content-Type", "text/plain; charset=utf-8"],
      ["Content-Length", String(body.length)],
      ...extra,
    ],
    body,
  };
};

const notFound = (): Reply => plain(404, "Not found.");

const redirectTo = (location: string): Reply => ({
  status: 302,
  headers: [
    ["Location", location],
    ["Content-Length", "0"],
  ],
});

const PRESERVED_FRAME: ReadonlySet<string> = new Set([
  "set-cookie",
  "x-frame-options",
  "referrer-policy",
  "access-control-allow-origin",
  "cross-origin-resource-policy",
  "x-content-type-options",
]);

/**
 * What every `/c/` and `/_/` reply carries, whatever its status. A reply of a route may not add a
 * cookie, a referrer, or a frame header: they are dropped here.
 */
const finalize = (reply: Reply, frame: boolean): Reply => {
  const kept = reply.headers.filter(([name]) => {
    const lower = name.toLowerCase();
    return !PRESERVED_FRAME.has(lower) && !(frame && lower === "cache-control");
  });
  const extra: Array<Header> = [
    ["Access-Control-Allow-Origin", "*"],
    ["Cross-Origin-Resource-Policy", "cross-origin"],
    ["Referrer-Policy", "no-referrer"],
    ["X-Content-Type-Options", "nosniff"],
  ];
  if (frame) {
    extra.push(["Cache-Control", "private, no-store"]);
  }
  return { ...reply, headers: [...kept, ...extra] };
};

const preflight = (): Reply => ({
  status: 204,
  headers: [
    ["Access-Control-Allow-Methods", ALLOW],
    ["Access-Control-Allow-Headers", "Range, If-None-Match, If-Range"],
    ["Access-Control-Max-Age", "600"],
    ["Vary", "Origin, Sec-Fetch-Dest"],
    ["Content-Length", "0"],
  ],
});

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

const decodeOnce = Option.liftThrowable(decodeURIComponent);

/** A path after `/c/<token>`: decoded once, and refused when it can climb out or is odd. */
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

// --- Runtime assets (`/_/`) ----------------------------------------------------------------------

/**
 * Make sure the registry holds the runtime files. A Node server builds or reads them on first use;
 * a Worker fills the registry at start, and its stub of the loader does nothing.
 */
export const ensureAssets: Effect.Effect<boolean> = Effect.gen(function* () {
  if (artifactAssetsLoaded()) {
    return true;
  }
  yield* Effect.tryPromise(async () => {
    const loader = await import("../artifacts/bundle.ts");
    loader.loadArtifactAssets();
  }).pipe(Effect.ignore);
  return artifactAssetsLoaded();
});

const serveAsset = (ctx: Ctx, rawName: string): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    // The names are plain ASCII: any escape, backslash or dot segment is a refusal, not a decode.
    if (rawName.includes("%") || rawName.includes("\\") || rawName.includes("//")) {
      return notFound();
    }
    if (rawName.split("/").some((part) => part === ".." || part === "." || part === "")) {
      return notFound();
    }
    if (!(yield* ensureAssets)) {
      return plain(503, "Assets unavailable.");
    }
    const asset = artifactAsset(rawName);
    if (asset === undefined) {
      return notFound();
    }
    const headers: Array<Header> = [
      ["Content-Type", asset.type],
      ["ETag", asset.etag],
      [
        "Cache-Control",
        asset.immutable ? "public, max-age=31536000, immutable" : "public, no-cache",
      ],
    ];
    const match = ctx.header("If-None-Match");
    if (match !== undefined && match.split(",").some((item) => item.trim() === asset.etag)) {
      return { status: 304, headers };
    }
    headers.push(["Content-Length", String(asset.bytes.byteLength)]);
    return ctx.isHead
      ? { status: 200, headers, body: new Uint8Array() }
      : { status: 200, headers, body: asset.bytes };
  });

// --- Frame files (`/c/`) -------------------------------------------------------------------------

const siteOrigin = (ctx: Ctx): string | undefined => {
  const base = ctx.shared.config.siteBaseUrl;
  return base === undefined ? undefined : base.replace(/\/+$/u, "");
};

const prefixFor = (site: string): Uint8Array =>
  bytes(`<!doctype html><script src="${site}/_/rt.js"></script>`);

const TYPED_ENTRIES: Readonly<Record<string, (bundlePath: string, title?: string) => string>> = {
  doc: docEntryHtml,
  sheet: sheetEntryHtml,
  design: designEntryHtml,
  slides: slidesEntryHtml,
  whiteboard: whiteboardEntryHtml,
};

/** Built-in entry HTML for a typed artifact when no custom `index.html` blob is stored. */
const typedEntryHtml = (
  artifactType: string,
  bundlePath: string,
  title: string | undefined,
): string | undefined => TYPED_ENTRIES[artifactType]?.(bundlePath, title);

/** Serve a synthesized HTML entry page with the same headers, framing prefix and ETag as a blob. */
const serveGeneratedEntry = (ctx: Ctx, site: string, csp: string, htmlText: string): Reply => {
  const dest = ctx.header("Sec-Fetch-Dest");
  const framed = dest === "iframe" || dest === "document";
  const prefix = framed ? prefixFor(site) : undefined;
  const raw = bytes(htmlText);
  const rawHash = sha256Hex(htmlText);
  const etag =
    prefix === undefined
      ? `"${rawHash}"`
      : `"${sha256Hex(`${new TextDecoder().decode(prefix)}\n${rawHash}`)}"`;
  const headers: Array<Header> = [
    ["Content-Type", "text/html; charset=utf-8"],
    ["Content-Security-Policy", csp],
    ["ETag", etag],
    ["Vary", "Sec-Fetch-Dest"],
  ];
  const match = ctx.header("If-None-Match");
  if (match !== undefined && match.split(",").some((item) => item.trim() === etag)) {
    return { status: 304, headers };
  }
  const body =
    prefix === undefined
      ? raw
      : (() => {
          const out = new Uint8Array(prefix.byteLength + raw.byteLength);
          out.set(prefix, 0);
          out.set(raw, prefix.byteLength);
          return out;
        })();
  headers.push(["Content-Length", String(body.byteLength)]);
  return ctx.isHead
    ? { status: 200, headers, body: new Uint8Array() }
    : { status: 200, headers, body };
};

/** The body of `source` behind `prefix`, as one stream. */
const withPrefix = (prefix: Uint8Array, source: ReadableStream<Uint8Array>) =>
  source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start: (controller) => {
        controller.enqueue(prefix);
      },
    }),
  );

const serveFrame = (ctx: Ctx, token: string, rest: string): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const site = siteOrigin(ctx);
    const auth = site === undefined ? undefined : yield* authorizeFrame(ctx, token);
    if (site === undefined || auth === undefined) {
      return notFound();
    }
    if (rest === "") {
      return redirectTo(`/c/${token}/${ctx.query === "" ? "" : `?${ctx.query}`}`);
    }
    const decoded = decodeRest(rest);
    if (decoded === undefined) {
      return notFound();
    }
    const artifactType = auth.row.artifactType ?? "";
    const cls = classifyArtifact(artifactType);
    const entry = asString(auth.draft["entry"]) ?? DEFAULT_SITE_ENTRY;
    const relative = decoded.slice(1);
    const wanted =
      relative === "" ? entry : relative.endsWith("/") ? `${relative}index.html` : relative;
    // `project/*` of a typed artifact is user content: it is served inert, like a project.
    const inert = cls === "project" || (cls === "typed" && isProjectPath(wanted));
    // The editor bundle of a typed artifact needs the registry, so load it first.
    yield* ensureAssets;
    const bundle = cls === "typed" ? typedBundlePath(artifactType) : undefined;
    const csp = artifactCsp({
      // The lease remembers the control origin that opened it: this listener only knows the site's.
      shell: auth.lease.shell,
      site,
      token,
      artifactType,
      mode: auth.claims.m,
      typedBundle: bundle,
      thirdParty: cdnOriginsFor(ctx.shared.config.interactiveCdn),
      inert,
    });
    const found = yield* store.siteAsset(auth.claims.d, auth.version, wanted);
    if (found === undefined) {
      // Typed artifacts created via CLI/API only accept commits under `project/`, so the server
      // synthesizes their built-in editor entry page whenever no `index.html` blob is stored.
      if (cls === "typed" && wanted === entry && bundle !== undefined) {
        const synthesized = typedEntryHtml(artifactType, bundle, asString(auth.draft["title"]));
        if (synthesized !== undefined) {
          return serveGeneratedEntry(ctx, site, csp, synthesized);
        }
      }
      return notFound();
    }
    const key = blobKey(found.sha256);
    const stored = yield* store.blobs.head(key);
    if (stored === undefined) {
      return notFound();
    }
    const size = stored.size;
    const type = found.mimeType ?? siteTypeOf(wanted) ?? "application/octet-stream";
    const isHtml = type.toLowerCase().startsWith("text/html");
    const dest = ctx.header("Sec-Fetch-Dest");
    const framed = isHtml && !inert && (dest === "iframe" || dest === "document");
    const prefix = framed ? prefixFor(site) : undefined;
    // The variant tag hashes the prefix and the blob hash: the same bytes in, the same tag out.
    const etag =
      prefix === undefined
        ? `"${found.sha256}"`
        : `"${sha256Hex(`${new TextDecoder().decode(prefix)}\n${found.sha256}`)}"`;
    const base: Array<Header> = [
      ["Content-Type", type],
      ["Content-Security-Policy", csp],
      ["ETag", etag],
    ];
    if (isHtml) {
      base.push(["Vary", "Sec-Fetch-Dest"]);
    }
    if (prefix === undefined) {
      base.push(["Accept-Ranges", "bytes"]);
    }
    const match = ctx.header("If-None-Match");
    if (match !== undefined && match.split(",").some((item) => item.trim() === etag)) {
      return { status: 304, headers: base };
    }
    // A framed page is one whole body: the prefix moves every offset, so Range is ignored.
    const ifRange = ctx.header("If-Range");
    const ask =
      prefix !== undefined || (ifRange !== undefined && ifRange !== etag)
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
    const bodyLength = range === undefined ? size : range.end - range.start + 1;
    const length = bodyLength + (prefix?.byteLength ?? 0);
    const headers: Array<Header> = [...base];
    if (range !== undefined) {
      headers.push(["Content-Range", `bytes ${range.start}-${range.end}/${size}`]);
    }
    headers.push(["Content-Length", String(length)]);
    const status = range === undefined ? 200 : 206;
    if (ctx.isHead || length === 0) {
      return { status, headers, body: new Uint8Array() };
    }
    if (bodyLength === 0 && prefix !== undefined) {
      return { status, headers, body: prefix };
    }
    const stream = yield* store.blobs.getStream(key, range);
    if (stream === undefined) {
      return notFound();
    }
    return {
      status,
      headers,
      stream: prefix === undefined ? stream : withPrefix(prefix, stream),
    };
  });

// --- Dispatch ------------------------------------------------------------------------------------

/** Answer one request under `/c/` or `/_/`. Never fails: every failure becomes a reply. */
export const dispatchArtifactSite = (ctx: Ctx): Effect.Effect<Reply> => {
  const frame = ctx.path.startsWith("/c/");
  const route: Effect.Effect<Reply, StoreError> = Effect.gen(function* () {
    if (ctx.method !== "GET" && ctx.method !== "HEAD" && ctx.method !== "OPTIONS") {
      return plain(405, "Method not allowed.", [["Allow", ALLOW]]);
    }
    if (!frame) {
      return ctx.method === "OPTIONS" ? preflight() : yield* serveAsset(ctx, ctx.path.slice(3));
    }
    const match = FRAME_ROUTE_RE.exec(ctx.path);
    if (match === null) {
      return notFound();
    }
    const token = match[1] ?? "";
    if (ctx.method === "OPTIONS") {
      const auth = yield* authorizeFrame(ctx, token);
      return auth === undefined ? notFound() : preflight();
    }
    return yield* serveFrame(ctx, token, match[2] ?? "");
  });
  return route.pipe(
    Effect.catch(() => Effect.succeed(plain(503, "Storage unavailable."))),
    Effect.catchDefect(() => Effect.succeed(plain(500, "Internal server error."))),
    Effect.map((reply) => finalize(reply, frame)),
  );
};
