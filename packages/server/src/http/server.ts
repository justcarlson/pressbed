/**
 * The two listeners. Each is a scoped `node:http` server: the scope's finalizer closes it, so a
 * SIGTERM or SIGINT that ends the main fiber also closes both sockets and the database.
 *
 * - The direct listener (`--host`/`--port`) never trusts `Tailscale-User-Login` and answers view
 *   routes with a 308 when `--redirect-view-base-url` is set.
 * - The proxy listener (`--proxy-host`/`--proxy-port`) trusts that header only from loopback and
 *   rejects a request that repeats it.
 *
 * Like the Python server, a listener admits `maxHandlers` connections at once, drops the rest,
 * answers each connection once, and ends one that stalls longer than the read timeout.
 */
import { Audit, Oidc } from "@pressbed/core";
import type { ArtifactHub } from "@pressbed/realtime";
import { Deferred, Duration, Effect, Predicate, Schema, Semaphore } from "effect";
import type { Scope } from "effect";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import { MissLimiter, RateLimiter } from "../store/limiters.ts";
import { Store } from "../store/store.ts";
import { buildId, registerAsset } from "../web/assets.ts";
import { dashboardBundle } from "../dashboard/bundle.ts";
import { dispatch } from "./app.ts";
import type { ServerConfig } from "./config.ts";
import { BodyReadError, makeWriteFence } from "./context.ts";
import type { Ctx, ListenerSettings, Reply, Shared } from "./context.ts";
import { PreviewCard } from "./preview-card.ts";
import { makePublicShare } from "./public-share.ts";
import { contentSweepLoop } from "./content-sweep.ts";
import { stderrLog, sweepLoop } from "./public-share-sweep.ts";
import { makeRealtimeHost } from "./realtime-host.ts";
import { splitTarget } from "@pressbed/themes/pyurl";
import { prefixOf } from "./reply.ts";
import { LOOPBACK_ADDRESSES, deriveSessionSecret, tsNetOrigin } from "./security.ts";

export class ListenerError extends Schema.TaggedError<ListenerError>()("ListenerError", {
  message: Schema.String,
}) {}

const MAX_HEADER_BYTES = 64 * 1024;

/** Downloads that may stream at once on one listener, apart from the `maxHandlers` request slots. */
const MAX_STREAMED_DOWNLOADS = 64;

/** How long a SIGTERM waits for open event streams to say goodbye. */
const DRAIN_STREAMS_MS = 1_500;

/** How long a SIGTERM then waits for requests in flight. With the above, under a 20s grace. */
const DRAIN_REQUESTS_MS = 10_000;

/** What `send` is about to stream: a file download, or an event stream that may stay for an hour. */
type StreamKind = "download" | "events";

/** `::ffff:1.2.3.4` is `1.2.3.4`. */
const plainAddress = (address: string | undefined): string => {
  const value = address ?? "";
  return value.startsWith("::ffff:") && value.includes(".") ? value.slice(7) : value;
};

/** Every header value, by lowercase name, in arrival order. Node joins repeats; Python keeps them. */
const headerTable = (raw: ReadonlyArray<string>): Map<string, Array<string>> => {
  const table = new Map<string, Array<string>>();
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [name = "", value = ""] = raw.slice(index, index + 2);
    const key = name.toLowerCase();
    table.set(key, [...(table.get(key) ?? []), value]);
  }
  return table;
};

/** `source_ip`: the last `X-Forwarded-For` of a trusted loopback proxy, else the peer. */
const sourceAddress = (peer: string, trusted: boolean, forwarded: string | undefined): string => {
  if (trusted && (peer === "127.0.0.1" || peer === "::1")) {
    const value = (forwarded ?? "").split(",").pop()?.trim() ?? "";
    if (isIP(value) !== 0) {
      return isIP(value) === 6
        ? (URL.parse(`http://[${value}]`)?.hostname.slice(1, -1) ?? peer)
        : value;
    }
  }
  return peer;
};

/** `auto_origin`: `https://<host>` from one validated `*.ts.net` host of the loopback proxy. */
const autoOrigin = (
  settings: ListenerSettings,
  peer: string,
  headers: Map<string, Array<string>>,
): string | undefined => {
  if (
    !(settings.autoBaseUrl && settings.trustTailscale && (peer === "127.0.0.1" || peer === "::1"))
  ) {
    return undefined;
  }
  for (const name of ["x-forwarded-host", "host"]) {
    const values = headers.get(name) ?? [];
    if (values.length === 0) {
      continue;
    }
    return values.length === 1 ? tsNetOrigin(values[0]) : undefined;
  }
  return undefined;
};

const readBody =
  (request: IncomingMessage) =>
  (length: number): Effect.Effect<Uint8Array, BodyReadError> =>
    length === 0
      ? Effect.succeed(new Uint8Array(0))
      : Effect.callback<Uint8Array, BodyReadError>((resume) => {
          const chunks: Array<Buffer> = [];
          let received = 0;
          let finished = false;
          const cleanup = () => {
            request.off("data", onData);
            request.off("end", onEnd);
            request.off("error", onEnd);
            request.off("close", onEnd);
          };
          const finish = (effect: Effect.Effect<Uint8Array, BodyReadError>) => {
            if (!finished) {
              finished = true;
              cleanup();
              resume(effect);
            }
          };
          function onData(chunk: Buffer) {
            chunks.push(chunk);
            received += chunk.length;
            if (received >= length) {
              finish(Effect.succeed(new Uint8Array(Buffer.concat(chunks).subarray(0, length))));
            }
          }
          function onEnd() {
            finish(Effect.fail(new BodyReadError({ message: "Request body was incomplete." })));
          }
          if (request.readableEnded || request.destroyed) {
            onEnd();
            return;
          }
          request.on("data", onData);
          request.once("end", onEnd);
          request.once("error", onEnd);
          request.once("close", onEnd);
          return Effect.sync(cleanup);
        });

/** The request body as a web stream. Reading pauses with the consumer, so a slow disk holds the client back. */
const requestStreams = new WeakMap<IncomingMessage, ReadableStream<Uint8Array>>();

/** One stream per request: a second read of the property gets the same stream, never a rival reader. */
const requestStream = (request: IncomingMessage): ReadableStream<Uint8Array> => {
  const known = requestStreams.get(request);
  if (known !== undefined) {
    return known;
  }
  const made = openRequestStream(request);
  requestStreams.set(request, made);
  return made;
};

const openRequestStream = (request: IncomingMessage): ReadableStream<Uint8Array> => {
  const chunks = request[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const next = await chunks.next();
      if (next.done === true) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    // A route that gives up (a body past its limit) answers and closes the connection.
    cancel: () => {
      request.pause();
    },
  });
};

const buildCtx = (request: IncomingMessage, settings: ListenerSettings, shared: Shared): Ctx => {
  const peer = plainAddress(request.socket.remoteAddress);
  const headers = headerTable(request.rawHeaders);
  if (settings.name === "site") {
    // The site listener is cookie-less: no route and no helper can see a cookie.
    headers.delete("cookie");
  }
  const method = (request.method ?? "GET").toUpperCase();
  const target = request.url ?? "/";
  const { path, query } = splitTarget(target);
  const baseUrl = (autoOrigin(settings, peer, headers) ?? settings.baseUrl ?? "").replace(
    /\/+$/,
    "",
  );
  const prefix = prefixOf(baseUrl);
  const routePath =
    prefix !== "" && (path === prefix || path.startsWith(`${prefix}/`))
      ? path.slice(prefix.length) || "/"
      : path;
  const forwarded = headers.get("x-forwarded-for")?.[0];
  return {
    method,
    isHead: method === "HEAD",
    target,
    path,
    query,
    routePath,
    clientAddress: peer,
    fromLoopback: LOOPBACK_ADDRESSES.has(peer),
    listener: settings,
    shared,
    baseUrl,
    header: (name) => headers.get(name.toLowerCase())?.[0],
    headerAll: (name) => headers.get(name.toLowerCase()) ?? [],
    readBody: readBody(request),
    get bodyStream() {
      return requestStream(request);
    },
    sourceIp: sourceAddress(peer, settings.trustTailscale, forwarded),
    duplicateTailscaleLogin: (headers.get("tailscale-user-login")?.length ?? 0) > 1,
  };
};

/**
 * Pipe a stream body to the response, one chunk at a time, and wait until the response is done. A
 * client that goes away cancels the stream, so no read goes on for a closed connection.
 */
const pipeBody = (
  response: ServerResponse,
  stream: ReadableStream<Uint8Array>,
): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const reader = stream.getReader();
    let finished = false;
    const stop = () => {
      if (!finished) {
        finished = true;
        response.off("close", stop);
        reader.cancel().then(noop, noop);
        resume(Effect.void);
      }
    };
    const pull = (): void => {
      reader.read().then(({ done, value }) => {
        if (finished) {
          return;
        }
        if (done) {
          finished = true;
          response.off("close", stop);
          response.end();
          resume(Effect.void);
          return;
        }
        if (response.write(value)) {
          pull();
        } else {
          response.once("drain", pull);
        }
      }, stop);
    };
    response.once("close", stop);
    pull();
    return Effect.sync(stop);
  });

const noop = (): void => undefined;

/**
 * End a reply's stream body that no reader will take. A stream that a reader already holds is the
 * reader's to cancel, so a locked stream is left alone; the rejection of `cancel` is dropped.
 */
const dropStream = (stream: ReadableStream<Uint8Array> | undefined): Effect.Effect<void> =>
  Effect.sync(() => {
    if (stream !== undefined && !stream.locked) {
      stream.cancel().then(noop, noop);
    }
  });

/**
 * Send one reply. HEAD keeps the headers and drops the body. One connection answers one request. A
 * stream body is piped; `onStream` runs first, so the caller can move the socket to the download pool.
 * A client that left before the reply is sent cancels the stream, so its permit and subscription end.
 */
export const send = (
  response: ServerResponse,
  head: boolean,
  reply: Reply,
  onStream: (kind: StreamKind) => boolean,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (response.writableEnded || response.destroyed) {
      return dropStream(reply.stream);
    }
    response.shouldKeepAlive = false;
    const flat: Array<string> = [];
    for (const [name, value] of reply.headers) {
      flat.push(name, value);
    }
    const { body, stream } = reply;
    if (stream === undefined) {
      response.writeHead(reply.status, flat);
      response.end(head ? undefined : body);
      return Effect.void;
    }
    if (head) {
      response.writeHead(reply.status, flat);
      response.end();
      return Effect.promise(() => stream.cancel());
    }
    // An event stream is never compressed: no route sets `Content-Encoding`, and a buffering encoder
    // would hold events back. It also outlives the socket's idle timeout on purpose.
    const events = reply.headers.some(
      ([name, value]) =>
        name.toLowerCase() === "content-type" &&
        value.toLowerCase().startsWith("text/event-stream"),
    );
    if (!onStream(events ? "events" : "download")) {
      response.writeHead(503, ["Content-Type", "text/plain; charset=utf-8", "Retry-After", "2"]);
      response.end("Too many open streams. Retry shortly.\n");
      return Effect.promise(() => stream.cancel());
    }
    if (events) {
      response.socket?.setTimeout(0);
      response.socket?.setNoDelay(true);
    }
    response.writeHead(reply.status, flat);
    if (events) {
      response.flushHeaders();
    }
    return pipeBody(response, stream);
  });

/**
 * Produce a reply and respond with it. A client that disconnects interrupts this fiber; a stream the
 * reply already holds has a permit and a hub subscription behind it, so an interrupt anywhere between
 * the reply and the pipe cancels it. Only the work of making the reply and of sending it can be
 * interrupted: the hand-over between the two cannot.
 */
export const answering = (
  produce: Effect.Effect<Reply>,
  respond: (reply: Reply) => Effect.Effect<void>,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    let held: ReadableStream<Uint8Array> | undefined;
    return Effect.uninterruptibleMask((restore) =>
      restore(produce).pipe(
        Effect.tap((reply) =>
          Effect.sync(() => {
            held = reply.stream;
          }),
        ),
        Effect.flatMap((reply) => restore(respond(reply))),
        Effect.ensuring(Effect.suspend(() => dropStream(held))),
      ),
    );
  });

const handleRequest = (
  request: IncomingMessage,
  response: ServerResponse,
  settings: ListenerSettings,
  shared: Shared,
  onStream: (kind: StreamKind) => boolean,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const ctx = buildCtx(request, settings, shared);
    // A long-poll sends nothing while it waits, so the socket's idle timeout must not reap it.
    if (ctx.path === "/api/events/poll") {
      request.socket.setTimeout(0);
    }
    return answering(dispatch(ctx), (reply) => send(response, ctx.isHead, reply, onStream));
  }).pipe(
    Effect.catchDefect(() =>
      Effect.sync(() => {
        response.destroy();
      }),
    ),
  );

interface Bound {
  readonly host: string;
  readonly port: number;
}

/** Listen on one address. A bind failure becomes a `ListenerError` with the Python wording. */
const listen = (
  server: Server,
  label: string,
  host: string,
  port: number,
): Effect.Effect<Bound, ListenerError> =>
  Effect.callback<Bound, ListenerError>((resume) => {
    const onError = (failure: Error) => {
      resume(
        Effect.fail(
          new ListenerError({
            message: `failed to bind ${label} listener at ${host}:${port}: ${failure.message}`,
          }),
        ),
      );
    };
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      const address = server.address();
      resume(
        typeof address === "object" && address !== null
          ? Effect.succeed({ host: address.address, port: address.port })
          : Effect.fail(new ListenerError({ message: `${label} listener has no address` })),
      );
    });
  });

const closeServer = (server: Server): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (!server.listening) {
      resume(Effect.void);
      return;
    }
    server.close(() => resume(Effect.void));
    server.closeAllConnections();
  });

/**
 * The staged shutdown of the listeners: tell every event stream to end (they reconnect to the next
 * server with their cursor), wait for the requests in flight, then cut what is left. The budgets
 * add up to less than the 20s a container gets between SIGTERM and SIGKILL.
 */
export const drainServers = (
  servers: ReadonlyArray<Server>,
  hub: ArtifactHub | undefined,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const open = servers.filter((server) => server.listening);
    if (open.length === 0) {
      return;
    }
    if (hub !== undefined) {
      yield* hub.drain(DRAIN_STREAMS_MS);
    }
    // `close` stops new connections now and calls back once the last one ends.
    yield* Effect.forEach(
      open,
      (server) =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        }),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.timeoutOption(Duration.millis(DRAIN_REQUESTS_MS)));
    for (const server of open) {
      server.closeAllConnections();
    }
  });

/**
 * Allow one request per connection. The server already answers with `Connection: close`, but a
 * client can pipeline more requests on the socket before the first reply. Node drops those with a
 * 503 before it emits `request`, so no extra handler fiber starts and `maxHandlers` (which counts
 * sockets) bounds the work.
 */
export const limitToOneRequestPerSocket = (server: Server): void => {
  server.maxRequestsPerSocket = 1;
};

/** One scoped listener. Not yet bound: `bind` does that. */
const makeListener = (
  settings: Deferred.Deferred<ListenerSettings>,
  shared: Shared,
): Effect.Effect<Server, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { readTimeoutSeconds, maxHandlers } = shared.config;
    const slots = yield* Semaphore.make(maxHandlers);
    // Streamed downloads hold a connection for a long time. They get their own pool, so a few big
    // files cannot starve the `maxHandlers` slots that every other request needs.
    const streams = yield* Semaphore.make(MAX_STREAMED_DOWNLOADS);
    const services = yield* Effect.context<never>();
    const run = Effect.runForkWith(services);
    /** The pool that holds each open socket: the request slots, or the download slots once it streams. */
    const pools = new WeakMap<Socket, "slots" | "streams" | "events">();
    // Node needs whole milliseconds: a float such as `1.005 * 1000` would throw.
    const readTimeoutMs = Math.max(1, Math.round(readTimeoutSeconds * 1000));
    return yield* Effect.acquireRelease(
      Effect.sync(() => {
        const server = createServer(
          {
            maxHeaderSize: MAX_HEADER_BYTES,
            // A blob upload or download runs far longer than any header or JSON body, so there is no
            // whole-request limit. The header limit and the idle socket timeout still bound a stall.
            requestTimeout: 0,
            headersTimeout: readTimeoutMs,
          },
          (request, response) => {
            // A request that lands before both listeners are bound waits for its settings.
            const fiber = run(
              Deferred.await(settings).pipe(
                Effect.flatMap((ready) =>
                  handleRequest(request, response, ready, shared, (kind) => {
                    const held = pools.get(request.socket);
                    const want = kind === "events" ? "events" : "streams";
                    if (held !== "slots") {
                      return held === want;
                    }
                    // An event stream is counted by `shared.sse`, which the route took from before it
                    // answered; a download takes one of the download slots.
                    if (kind === "download" && !Effect.runSync(streams.takeIfAvailable(1))) {
                      return false;
                    }
                    pools.set(request.socket, want);
                    Effect.runSync(slots.release(1));
                    return true;
                  }),
                ),
              ),
            );
            response.once("close", () => {
              fiber.interruptUnsafe();
            });
          },
        );
        server.setTimeout(readTimeoutMs);
        limitToOneRequestPerSocket(server);
        server.on("connection", (socket) => {
          // Bounded admission: past `maxHandlers` open connections, drop the new one.
          if (!Effect.runSync(slots.takeIfAvailable(1))) {
            socket.destroy();
            return;
          }
          pools.set(socket, "slots");
          socket.once("close", () => {
            const held = pools.get(socket);
            if (held !== "events") {
              Effect.runSync((held === "streams" ? streams : slots).release(1));
            }
            pools.delete(socket);
          });
        });
        server.on("clientError", (_error, socket) => {
          if (socket.writable) {
            socket.end(
              "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            );
          } else {
            socket.destroy();
          }
        });
        return server;
      }),
      closeServer,
    );
  });

const announce = (line: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stdout.write(`${line}\n`);
  });

/**
 * Open both listeners, print the banner lines, and return. The listeners stay open until the
 * surrounding scope closes. Needs `Store`, `RateLimiter`, `MissLimiter` and `Audit`; `OidcClient`
 * joins when `config.oidc` is set.
 */
export const serve = (
  config: ServerConfig,
): Effect.Effect<
  void,
  ListenerError,
  Scope.Scope | Store | RateLimiter | MissLimiter | PreviewCard | Audit.Audit | Oidc.OidcClient
> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const rateLimiter = yield* RateLimiter;
    const missLimiter = yield* MissLimiter;
    const previewCard = yield* PreviewCard;
    const audit = yield* Audit.Audit;
    const oidc = config.oidc === undefined ? undefined : yield* Oidc.OidcClient;

    // The dashboard script is a built asset: register it before the first readiness check.
    registerAsset("dashboard.js", dashboardBundle(), "text/javascript; charset=utf-8");

    const writeFence = yield* makeWriteFence(config.readOnly);
    // Internet links run their deployments in this scope, so shutdown waits for a job in flight.
    const publicShare =
      config.publicShare === undefined
        ? undefined
        : yield* makePublicShare(config.publicShare, writeFence);
    // The optional expiry sweep timer. Off unless PRESSBED_PUBLIC_SWEEP_INTERVAL is set.
    if (publicShare !== undefined && config.publicShare?.sweepIntervalMs !== undefined) {
      yield* Effect.forkScoped(
        sweepLoop({
          intervalMs: config.publicShare.sweepIntervalMs,
          fence: writeFence,
          sweep: publicShare.sweep,
          log: stderrLog,
        }),
      );
    }

    // A stream needs the process to stay up and to hold the connection open: a Worker has neither.
    // An unreadable event log at start-up is as fatal as an unreadable store.
    const realtime = yield* Effect.mapError(
      makeRealtimeHost(store),
      () => new ListenerError({ message: "Cannot read the event log." }),
    );

    const shared: Shared = {
      config,
      hub: realtime.hub,
      sse: realtime.sse,
      writeFence,
      publicShare,
      store,
      rateLimiter,
      missLimiter,
      previewCard,
      audit,
      oidc,
      token: config.token,
      sessionSecret: config.sessionSecret ?? deriveSessionSecret(config.token),
      deviceSources: new Map(),
      buildId: yield* Effect.sync(() => buildId(import.meta.filename)),
    };

    yield* Effect.forkScoped(contentSweepLoop(shared));

    const primaryReady = yield* Deferred.make<ListenerSettings>();
    const proxyReady = yield* Deferred.make<ListenerSettings>();
    const siteReady = yield* Deferred.make<ListenerSettings>();
    const primary = yield* makeListener(primaryReady, shared);
    const proxy =
      config.proxyHost === undefined ? undefined : yield* makeListener(proxyReady, shared);
    const site = config.siteHost === undefined ? undefined : yield* makeListener(siteReady, shared);

    // Finalizers run last-in first, so this one drains before each listener closes its own socket.
    yield* Effect.addFinalizer(() =>
      drainServers([primary, proxy, site].filter(Predicate.isNotUndefined), shared.hub),
    );

    // The site listener binds first, so a clash on any of the three stops start-up.
    const siteBound =
      site === undefined || config.siteHost === undefined
        ? undefined
        : yield* listen(site, "site", config.siteHost, config.sitePort ?? 0);

    // Bind the proxy first, like the Python server, so a clash on either one stops start-up.
    const proxyBound =
      proxy === undefined || config.proxyHost === undefined
        ? undefined
        : yield* listen(proxy, "proxy", config.proxyHost, config.proxyPort ?? 0);
    const primaryBound = yield* listen(primary, "primary", config.host, config.port);

    const baseUrl = config.autoBaseUrl
      ? ""
      : config.baseUrl !== ""
        ? config.baseUrl
        : `http://${primaryBound.host}:${primaryBound.port}`;
    const fallback = baseUrl === "" ? `http://${primaryBound.host}:${primaryBound.port}` : baseUrl;
    yield* Deferred.succeed(primaryReady, {
      name: "direct",
      host: primaryBound.host,
      port: primaryBound.port,
      trustTailscale: false,
      tailscaleViewer: false,
      ownerLogin: undefined,
      allowedLogins: new Set<string>(),
      redirectViewBaseUrl: config.redirectViewBaseUrl || undefined,
      autoBaseUrl: false,
      baseUrl: fallback,
    });
    if (proxyBound !== undefined) {
      yield* Deferred.succeed(proxyReady, {
        name: "proxy",
        host: proxyBound.host,
        port: proxyBound.port,
        trustTailscale: config.trustTailscale,
        tailscaleViewer: config.tailscaleViewer && config.trustTailscale,
        ownerLogin: config.ownerLogin,
        allowedLogins: config.allowedLogins,
        redirectViewBaseUrl: undefined,
        autoBaseUrl: config.autoBaseUrl,
        baseUrl: fallback,
      });
    }

    if (siteBound !== undefined) {
      // The site listener never trusts ambient Tailscale identity: in separate-host mode all sites
      // share the site origin, so capability minting for private sites stays on the control origin.
      yield* Deferred.succeed(siteReady, {
        name: "site",
        host: siteBound.host,
        port: siteBound.port,
        trustTailscale: false,
        tailscaleViewer: false,
        ownerLogin: config.ownerLogin,
        allowedLogins: config.allowedLogins,
        redirectViewBaseUrl: undefined,
        autoBaseUrl: false,
        baseUrl: config.siteBaseUrl ?? `http://${siteBound.host}:${siteBound.port}`,
        siteSandboxMode: config.siteSandboxMode ?? "opaque",
        controlBaseUrl: baseUrl === "" ? undefined : baseUrl,
      });
    }

    yield* announce(`Pressbed listening on http://${primaryBound.host}:${primaryBound.port}`);
    if (siteBound !== undefined) {
      yield* announce(
        `Pressbed site listener on http://${siteBound.host}:${siteBound.port} ` +
          `(${config.siteSandboxMode ?? "opaque"})`,
      );
    }
    if (proxyBound !== undefined) {
      yield* announce(
        `Pressbed proxy backend listening on http://${proxyBound.host}:${proxyBound.port}`,
      );
    }
  });
