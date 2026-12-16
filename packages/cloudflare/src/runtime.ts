/**
 * The Pressbed server inside one Durable Object: its SQLite is the metadata store, its
 * `blob_objects` table (or an R2 bucket) holds the page objects, and `dispatch` serves every
 * request. One object serves the whole instance, so the in-process write lock is the only
 * writer lock that the store needs.
 */
import { Audit } from "@pressbed/core";
import { AuditSink, layer as auditLayer } from "@pressbed/core/audit";
import { SqliteClient } from "@effect/sql-sqlite-do";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { Effect, Layer, ManagedRuntime, Result } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  BodyReadError,
  MissLimiter,
  PreviewCard,
  R2BlobStore,
  RateLimiter,
  SqlBlobStore,
  Store,
  assetsDigest,
  MAX_REQUEST_BYTES,
  deriveSessionSecret,
  dispatch,
  makeWriteFence,
  readPersistedFence,
  writePersistedFence,
  prefixOf,
  registerAsset,
  splitTarget,
} from "@pressbed/server/portable";
import type { Ctx, ListenerSettings, Reply, ServerConfig, Shared } from "@pressbed/server/portable";
import { registerArtifactAssets } from "../../server/src/artifacts/registry.ts";
import { makeAccessVerifier } from "./access.ts";
import type { AccessIdentity, AccessVerifier } from "./access.ts";
import {
  accessSettings,
  auditHmacKey,
  configProblem,
  serverConfigFromEnv,
  stringBindings,
} from "./env.ts";
import type { Env } from "./env.ts";
import { artifactFiles } from "pressbed:artifacts";
import { dashboardBundle } from "pressbed:dashboard";

/** The release that audit rows carry. */
export const RELEASE = "pressbed-cloudflare";

/**
 * The build id that the page assets carry. `build.ts` bakes in the git commit (or a digest of the
 * sources, outside a checkout), so two builds of different code never share an id. Without the
 * define, such as in a unit test over the sources, the digest of the assets stands in.
 */
export const workerBuildId = (): string =>
  typeof __PRESSBED_WORKER_BUILD_ID__ !== "undefined" && __PRESSBED_WORKER_BUILD_ID__ !== ""
    ? __PRESSBED_WORKER_BUILD_ID__
    : assetsDigest().slice(0, 12);

const ACCESS_HEADER = "cf-access-jwt-assertion";

/** A site-origin request never carries the control origin's credentials. */
const SITE_STRIPPED_HEADERS = ["cookie", ACCESS_HEADER] as const;

/** True when the request is for the cookie-less site origin (`PRESSBED_SITE_BASE_URL`). */
export const isSiteRequest = (url: URL, config: ServerConfig): boolean => {
  const site = config.siteBaseUrl === undefined ? undefined : URL.parse(config.siteBaseUrl);
  return site !== null && site !== undefined && site.host === url.host;
};

/** The request headers that the server trusts only from a verified Access identity. */
const TRUSTED_HEADERS = ["tailscale-user-login", "tailscale-user-name"] as const;

const consoleSink = Layer.succeed(
  AuditSink,
  AuditSink.of({
    write: (stream, line) =>
      Effect.sync(() => {
        if (stream === "stdout") {
          console.log(line);
        } else {
          console.error(line);
        }
      }),
  }),
);

/** The largest request body that the Worker buffers. A bigger one answers 413 before any read. */
export const MAX_BUFFERED_BODY = 100 * 1024 * 1024;

const BODYLESS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The body is read whole, up front. The platform decodes the framing (a client may send chunked
 * data, and the Worker-to-Durable-Object hop always may), so the Worker sets `Content-Length` to
 * the real size and drops `Transfer-Encoding`: the handlers then check one true length.
 */
const readBody =
  (body: Uint8Array) =>
  (length: number): Effect.Effect<Uint8Array, BodyReadError> =>
    length <= body.length
      ? Effect.succeed(body.subarray(0, length))
      : Effect.fail(new BodyReadError({ message: "Request body was incomplete." }));

/** The body cap of a request. `/mcp` takes a small JSON body, so it gets the request cap, not the upload cap. */
const bodyCap = (request: Request): number =>
  new URL(request.url).pathname === "/mcp" ? MAX_REQUEST_BYTES : MAX_BUFFERED_BODY;

/** Read a body stream and stop as soon as it passes the cap: a chunked body has no declared size. */
const readCapped = async (request: Request): Promise<Uint8Array | "too_large"> => {
  const cap = bodyCap(request);
  const stream = request.body;
  if (stream === null) {
    return new Uint8Array(0);
  }
  const reader = stream.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  let next = await reader.read();
  while (!next.done) {
    size += next.value.byteLength;
    if (size > cap) {
      await reader.cancel();
      return "too_large";
    }
    chunks.push(next.value);
    next = await reader.read();
  }
  const whole = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    whole.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return whole;
};

/** The whole body, `"too_large"` past the cap, or `undefined` when the stream breaks. */
const bufferBody = (request: Request): Effect.Effect<Uint8Array | "too_large" | undefined> =>
  BODYLESS.has(request.method.toUpperCase())
    ? Effect.succeed(new Uint8Array(0))
    : Effect.tryPromise(() => readCapped(request)).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );

/**
 * Upload routes whose body is a blob: the handler reads it as a stream and hashes it as it arrives,
 * so the Worker does not buffer it first. They take a PUT and nothing else.
 */
const STREAMING_PUT_RE =
  /\/api\/(?:blobs\/[0-9a-f]{64}|uploads\/sessions\/[A-Za-z0-9_-]{8,64}\/parts\/\d{1,5}|admin\/snapshot\/blobs\/[0-9a-f]{64}|ingest\/derivatives\/[A-Za-z0-9-]{2,40}\/[a-z_]{3,16})$/u;

const isStreamingUpload = (request: Request): boolean =>
  request.method.toUpperCase() === "PUT" && STREAMING_PUT_RE.test(new URL(request.url).pathname);

const headerView = (headers: Headers) => ({
  header: (name: string) => headers.get(name) ?? undefined,
  headerAll: (name: string) => {
    const value = headers.get(name);
    return value === null ? [] : [value];
  },
});

interface BuildInput {
  readonly request: Request;
  readonly body: Uint8Array;
  readonly shared: Shared;
  readonly identity: AccessIdentity | undefined;
  /** The request body as a stream, for a route that reads it in pieces. */
  readonly bodyStream?: ReadableStream<Uint8Array> | undefined;
}

/** The `Ctx` for one Worker request. */
export const buildCtx = ({ request, body, shared, identity, bodyStream }: BuildInput): Ctx => {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const target = `${url.pathname}${url.search}`;
  const { path, query } = splitTarget(target);
  const headers = new Headers(request.headers);
  // The site origin has no cookie and no identity: a page there runs sandboxed, and its requests
  // must not carry the control origin's session or a verified Access token.
  const onSite = isSiteRequest(url, shared.config);
  if (onSite) {
    for (const name of SITE_STRIPPED_HEADERS) {
      headers.delete(name);
    }
  }
  // Only this Worker may say who the caller is.
  for (const name of TRUSTED_HEADERS) {
    headers.delete(name);
  }
  headers.delete("transfer-encoding");
  // A streamed body keeps the length the client declared; the handler checks it.
  if (bodyStream === undefined) {
    if (BODYLESS.has(method) && body.length === 0) {
      headers.delete("content-length");
    } else {
      headers.set("content-length", String(body.length));
    }
  }
  if (identity !== undefined && !onSite) {
    headers.set("tailscale-user-login", identity.login);
    headers.set("tailscale-user-name", identity.name);
  }
  const baseUrl = onSite
    ? url.origin
    : (shared.config.baseUrl !== "" ? shared.config.baseUrl : url.origin).replace(/\/+$/u, "");
  const prefix = onSite ? "" : prefixOf(baseUrl);
  const routePath =
    prefix !== "" && (path === prefix || path.startsWith(`${prefix}/`))
      ? path.slice(prefix.length) || "/"
      : path;
  const peer = request.headers.get("cf-connecting-ip") ?? "0.0.0.0";
  const listener: ListenerSettings = onSite
    ? {
        name: "site",
        host: url.hostname,
        port: 443,
        trustTailscale: false,
        tailscaleViewer: false,
        ownerLogin: undefined,
        allowedLogins: new Set(),
        redirectViewBaseUrl: undefined,
        autoBaseUrl: false,
        baseUrl,
        siteSandboxMode: "opaque",
        controlBaseUrl: shared.config.baseUrl === "" ? undefined : shared.config.baseUrl,
      }
    : {
        name: "proxy",
        host: url.hostname,
        port: 443,
        trustTailscale: shared.config.trustTailscale,
        tailscaleViewer: false,
        ownerLogin: shared.config.ownerLogin === "" ? undefined : shared.config.ownerLogin,
        allowedLogins: shared.config.allowedLogins,
        redirectViewBaseUrl: undefined,
        autoBaseUrl: false,
        baseUrl,
      };
  return {
    method,
    isHead: method === "HEAD",
    target,
    path,
    query,
    routePath,
    clientAddress: peer,
    // A verified Access identity stands where the loopback Tailscale proxy stands on Node.
    fromLoopback: identity !== undefined && !onSite,
    listener,
    shared,
    baseUrl,
    ...headerView(headers),
    readBody: readBody(body),
    ...(bodyStream === undefined ? {} : { bodyStream }),
    sourceIp: peer,
    duplicateTailscaleLogin: false,
  };
};

/** The workerd global that sends a stream with a known length. It is absent under Node. */
declare const FixedLengthStream:
  | (new (size: number) => {
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<Uint8Array>;
    })
  | undefined;

const ignore = (): void => undefined;

/**
 * workerd drops a manual Content-Length from a stream body and sends it chunked. A fixed-length stream
 * of the same size keeps the header, so a player sees the true size. A stream with no valid size
 * passes through as it is.
 */
const sizedStream = (
  stream: ReadableStream<Uint8Array>,
  length: string | null,
): ReadableStream<Uint8Array> => {
  const size = length !== null && /^[0-9]{1,15}$/.test(length) ? Number(length) : undefined;
  if (size === undefined || typeof FixedLengthStream === "undefined") {
    return stream;
  }
  const fixed = new FixedLengthStream(size);
  stream.pipeTo(fixed.writable).then(ignore, ignore);
  return fixed.readable;
};

/**
 * A `Reply` as a Worker `Response`. The platform sets Content-Length for a buffered body. A stream
 * and a HEAD answer keep the length the route computed, so a client sees the true size.
 */
export const toResponse = (reply: Reply, head: boolean): Response => {
  const keepLength = head || reply.stream !== undefined;
  const headers = new Headers();
  for (const [name, value] of reply.headers) {
    if (keepLength || name.toLowerCase() !== "content-length") {
      headers.append(name, value);
    }
  }
  const noBody = head || [101, 204, 205, 304].includes(reply.status);
  // A gzipped asset body is already encoded; `manual` stops workerd from compressing it again.
  const init: ResponseInit & { readonly encodeBody?: "manual" } = headers.has("content-encoding")
    ? { status: reply.status, headers, encodeBody: "manual" }
    : { status: reply.status, headers };
  if (noBody) {
    return new Response(null, init);
  }
  if (reply.stream !== undefined) {
    return new Response(sizedStream(reply.stream, headers.get("content-length")), init);
  }
  return new Response(
    reply.body === undefined ? null : (reply.body as Uint8Array<ArrayBuffer>),
    init,
  );
};

const failure = (status: number, message: string): Response =>
  Response.json(
    { ok: false, error: message },
    { status, headers: { "cache-control": "no-store" } },
  );

export interface App {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

/** The Effect pieces that the app needs, built once per Durable Object start. */
const appLayer = (storage: DurableObjectStorage, env: Env, config: ServerConfig) => {
  const environ = stringBindings(env);
  const audit = auditLayer({
    release: RELEASE,
    hmacKey: auditHmacKey(environ) || deriveSessionSecret(config.token),
  }).pipe(Layer.provide(consoleSink));
  const sql = SqliteClient.layer({ storage });
  const store = Store.layerWith({
    root: "durable-object",
    blobs: env.BLOBS === undefined ? (db) => SqlBlobStore(db) : R2BlobStore(env.BLOBS),
    versions: "table",
  }).pipe(Layer.provide(Layer.mergeAll(sql, audit)));
  return Layer.mergeAll(store, audit, FetchHttpClient.layer);
};

/**
 * Start the app over a Durable Object's storage. The result never rejects: a bad configuration or a
 * store that will not open answers every request with a 503.
 */
export const startApp = async (storage: DurableObjectStorage, env: Env): Promise<App> => {
  const environ = stringBindings(env);
  const problem = configProblem(environ);
  if (problem !== undefined) {
    return {
      fetch: () => Promise.resolve(failure(503, `Pressbed is not configured. ${problem}`)),
      dispose: () => Promise.resolve(),
    };
  }
  const config = serverConfigFromEnv(environ);
  const runtime = ManagedRuntime.make(appLayer(storage, env, config));
  const dispose = () => runtime.dispose();
  const built = await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* runtime.contextEffect;
      const store = yield* Store.pipe(Effect.provide(context));
      const audit = yield* Audit.Audit.pipe(Effect.provide(context));
      registerAsset("dashboard.js", dashboardBundle(), "text/javascript; charset=utf-8");
      registerArtifactAssets(artifactFiles());
      const access = accessSettings(environ);
      const verifier: AccessVerifier | undefined =
        access === undefined
          ? undefined
          : yield* makeAccessVerifier(access).pipe(Effect.provide(context));
      const shared: Shared = {
        config,
        // The env flag always freezes at start. Otherwise the fence an admin last set comes back, so
        // an evicted and rebuilt Durable Object does not unfreeze a source in the middle of a move.
        writeFence: yield* makeWriteFence(
          config.readOnly || (yield* readPersistedFence(store.db)),
          (readOnly) => writePersistedFence(store.db, readOnly),
        ),
        store,
        rateLimiter: yield* RateLimiter.make,
        missLimiter: yield* MissLimiter.make,
        previewCard: yield* PreviewCard.make({ rendererVersion: config.previewRenderer }),
        audit,
        oidc: undefined,
        token: config.token,
        sessionSecret: config.sessionSecret ?? deriveSessionSecret(config.token),
        deviceSources: new Map(),
        buildId: workerBuildId(),
        // Internet links need the Node file system: a Worker never offers them.
        publicShare: undefined,
      };
      return { shared, verifier };
    }).pipe(Effect.result),
  );
  if (!Result.isSuccess(built)) {
    await dispose();
    return {
      fetch: () => Promise.resolve(failure(503, "Pressbed storage is unavailable.")),
      dispose: () => Promise.resolve(),
    };
  }
  const { shared, verifier } = built.success;
  const handle = (request: Request): Effect.Effect<Response> =>
    Effect.gen(function* () {
      const declaredText = request.headers.get("content-length");
      if (declaredText !== null && !/^\d+$/.test(declaredText.trim())) {
        return failure(400, "Content-Length is not a number.");
      }
      if (declaredText !== null && Number(declaredText) > bodyCap(request)) {
        return failure(413, "Request body too large.");
      }
      const streamed = isStreamingUpload(request);
      const body = streamed ? new Uint8Array(0) : yield* bufferBody(request);
      if (body === "too_large") {
        return failure(413, "Request body too large.");
      }
      if (body === undefined) {
        return failure(400, "Request body was incomplete.");
      }
      const token = request.headers.get(ACCESS_HEADER);
      const identity =
        verifier === undefined || token === null ? undefined : yield* verifier.verify(token);
      const ctx = buildCtx({
        request,
        body,
        shared,
        identity,
        ...(streamed ? { bodyStream: request.body ?? new Blob([]).stream() } : {}),
      });
      const reply = yield* dispatch(ctx);
      return toResponse(reply, ctx.isHead);
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.catchDefect(() => Effect.succeed(failure(500, "Internal server error."))),
    );
  return {
    fetch: (request) => Effect.runPromise(handle(request)),
    dispose,
  };
};
