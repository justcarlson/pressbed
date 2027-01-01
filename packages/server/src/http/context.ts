/**
 * Request context and reply types for the HTTP layer.
 *
 * Every route is `(ctx: Ctx) => Effect<Reply, Early | StoreError>`. A route builds a `Reply` and
 * one writer sends it, so HEAD, headers and `Set-Cookie` follow one path. A helper that must stop
 * the route (an auth refusal) fails with `Early`, and the dispatcher turns it into its reply.
 */
import { Data, Deferred, Effect, Option, Ref } from "effect";
import type { Context } from "effect";
import type { Audit, Oidc } from "@pressbed/core";
import type { ArtifactHub, SsePool } from "@pressbed/realtime";
import type { StorageError } from "../store/errors.ts";
import type { MissLimiterShape, RateLimiterShape } from "../store/limiters.ts";
import type { StoreShape } from "../store/store.ts";
import type { Doc } from "../store/util.ts";
import type { ServerConfig, SiteSandboxMode } from "./config.ts";
import type { PreviewCardShape } from "./preview-card.ts";
import type { PublicShareShape } from "./public-share-contract.ts";

export type Header = readonly [name: string, value: string];

/**
 * One finished response. `body` is absent for a redirect or an empty reply. `stream` is a body the
 * writer pipes to the client (a file download); its route sets `Content-Length` itself, and a reply
 * never has both.
 */
export interface Reply {
  readonly status: number;
  readonly headers: ReadonlyArray<Header>;
  readonly body?: Uint8Array | undefined;
  readonly stream?: ReadableStream<Uint8Array> | undefined;
}

/** Stop the route and send `reply`. */
export class Early extends Data.TaggedError("Early")<{ readonly reply: Reply }> {}

/** The body ended early, was cut off, or took too long. */
export class BodyReadError extends Data.TaggedError("BodyReadError")<{
  readonly message: string;
}> {}

/** One identity: a session, an API key, a view cookie or a passive Tailscale reader. */
export type Who = Doc;

/** Settings of one listener. The direct and proxy listeners differ only here. */
export interface ListenerSettings {
  readonly name: "direct" | "proxy" | "site";
  /** The bound address, for the `http://host:port` fallback base URL. */
  readonly host: string;
  readonly port: number;
  readonly trustTailscale: boolean;
  readonly tailscaleViewer: boolean;
  readonly ownerLogin: string | undefined;
  readonly allowedLogins: ReadonlySet<string>;
  /** Set on the direct listener only: view routes answer with a 308 to this base. */
  readonly redirectViewBaseUrl: string | undefined;
  /** `BASE_URL=auto`: derive the origin from a validated `*.ts.net` host (proxy only). */
  readonly autoBaseUrl: boolean;
  /** The configured base URL, or `undefined`. */
  readonly baseUrl: string | undefined;
  /** Site listener only: how a site page is isolated from the other sites. Default `opaque`. */
  readonly siteSandboxMode?: SiteSandboxMode | undefined;
  /** Site listener only: the control origin, for the hop from a bare `/s/<ref>` to `/f/<ref>`. */
  readonly controlBaseUrl?: string | undefined;
}

/**
 * The READ_ONLY write fence. While it is on, every request that changes state answers 503 and
 * reads are served. It starts from `PRESSBED_READ_ONLY=1` (or `TAILPLAN_READ_ONLY=1`) and an admin
 * can flip it at run time, which is how a stateful move freezes the source.
 */
export interface WriteFence {
  readonly isReadOnly: Effect.Effect<boolean>;
  /**
   * Turn the fence on or off. Turning it on stops new writes at once and then waits for every
   * write already admitted to finish, so a caller that sees it return knows no write is still
   * running and none will commit later. Interrupting the wait leaves the fence on. With a
   * persistence hook the new state is saved first, and a failed save leaves the fence unchanged.
   */
  readonly set: (readOnly: boolean) => Effect.Effect<void, StorageError>;
  /**
   * Run `write` as an admitted write, or give `None` without running it while the fence is on. The
   * check and the in-flight count are one step, so a write is either refused or counted, and
   * `set(true)` waits for the count to reach zero.
   */
  readonly admit: <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.Effect<Option.Option<A>, E, R>;
  /**
   * Like `admit`, but also admits `write` while a freeze waits, as long as an admitted write is
   * still running. Call it only from inside an admitted write, to hand follow-up work to a
   * background fiber: the freeze has not returned yet, so it waits for this write too. Gives
   * `None` only after a freeze has returned.
   */
  readonly admitNested: <A, E, R>(
    write: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
}

interface FenceState {
  readonly readOnly: boolean;
  /** Admitted writes that have not finished. */
  readonly active: number;
  /** Gates a freeze waits on, opened when `active` reaches zero. */
  readonly idle: ReadonlyArray<Deferred.Deferred<void>>;
}

/**
 * A fence in memory, starting as `initial`. `persist` saves each change before it takes effect, for
 * a host (a Durable Object) that can be rebuilt and must come back in the same state.
 */
export const makeWriteFence = (
  initial: boolean,
  persist: (readOnly: boolean) => Effect.Effect<void, StorageError> = () => Effect.void,
): Effect.Effect<WriteFence> =>
  Effect.map(Ref.make<FenceState>({ readOnly: initial, active: 0, idle: [] }), (state) => {
    const release = Effect.flatMap(
      Ref.modify(state, (current): [ReadonlyArray<Deferred.Deferred<void>>, FenceState] => {
        const active = current.active - 1;
        return active === 0
          ? [current.idle, { ...current, active, idle: [] }]
          : [[], { ...current, active }];
      }),
      (gates) =>
        Effect.forEach(gates, (gate) => Deferred.succeed(gate, undefined), { discard: true }),
    );
    /** Count `write` in, or refuse it. `nested` also counts it in while a freeze still waits. */
    const guarded = <A, E, R>(
      write: Effect.Effect<A, E, R>,
      nested: boolean,
    ): Effect.Effect<Option.Option<A>, E, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(
          Ref.modify(state, (current): [boolean, FenceState] =>
            current.readOnly && !(nested && current.active > 0)
              ? [false, current]
              : [true, { ...current, active: current.active + 1 }],
          ),
          (admitted): Effect.Effect<Option.Option<A>, E, R> =>
            admitted
              ? restore(write).pipe(Effect.map(Option.some), Effect.ensuring(release))
              : Effect.succeed(Option.none()),
        ),
      );
    return {
      isReadOnly: Effect.map(Ref.get(state), (current) => current.readOnly),
      set: (readOnly: boolean) =>
        persist(readOnly).pipe(
          Effect.andThen(
            readOnly
              ? Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    const gate = yield* Deferred.make<void>();
                    const mustWait = yield* Ref.modify(state, (current): [boolean, FenceState] =>
                      current.active === 0
                        ? [false, { ...current, readOnly: true }]
                        : [true, { ...current, readOnly: true, idle: [...current.idle, gate] }],
                    );
                    if (mustWait) {
                      yield* restore(Deferred.await(gate));
                    }
                  }),
                )
              : Ref.update(state, (current) => ({ ...current, readOnly: false })),
          ),
        ),
      admit: <A, E, R>(write: Effect.Effect<A, E, R>) => guarded(write, false),
      admitNested: <A, E, R>(write: Effect.Effect<A, E, R>) => guarded(write, true),
    };
  });

/** True for `1`, `true`, `yes` or `on`, in any case and with spaces around it. */
export const isOnFlag = (value: string | undefined): boolean =>
  ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());

/** True for `1`, `true`, `yes` or `on` in either brand's `READ_ONLY` variable. */
export const readOnlyFromEnv = (environ: Readonly<Record<string, string | undefined>>): boolean =>
  ["PRESSBED_READ_ONLY", "TAILPLAN_READ_ONLY"].some((name) => isOnFlag(environ[name]));

/** State shared by both listeners. */
export interface Shared {
  readonly config: ServerConfig;
  readonly writeFence: WriteFence;
  readonly store: StoreShape;
  readonly rateLimiter: RateLimiterShape;
  readonly missLimiter: MissLimiterShape;
  readonly previewCard: PreviewCardShape;
  readonly audit: Context.Service.Shape<typeof Audit.Audit>;
  readonly oidc: Oidc.OidcClientApi | undefined;
  /** The upload token (bootstrap key). */
  readonly token: string;
  /** Key for browser cookies: the dedicated secret, else one derived from the token. */
  readonly sessionSecret: string;
  /** Device-login source tracking, shared by both listeners (LRU, oldest first). */
  readonly deviceSources: Map<string, number>;
  /** The 12-character build id, from the server entry file and the web assets. */
  readonly buildId: string;
  /** Internet links. Absent when `PRESSBED_PUBLIC_*` is not set, and on a Worker. */
  readonly publicShare?: PublicShareShape | undefined;
  /** The artifact event hub. Absent on a host that cannot hold a stream open (a Worker). */
  readonly hub?: ArtifactHub | undefined;
  /** The open-stream pool: 256 streams in all, 8 per principal. Absent with the hub. */
  readonly sse?: SsePool | undefined;
}

/** The request, as a route sees it. */
export interface Ctx {
  readonly mcpAccess?: Who;
  readonly method: string;
  /** `GET` for `HEAD`: the writer drops the body for HEAD. */
  readonly isHead: boolean;
  /** The raw request target: `/path?query`. */
  readonly target: string;
  /** The path part of the target (no query, no fragment). */
  readonly path: string;
  /** The query string, without the `?`. */
  readonly query: string;
  /** `path` with the base-URL prefix removed. */
  readonly routePath: string;
  readonly clientAddress: string;
  /** True when the client address is one of the loopback addresses. */
  readonly fromLoopback: boolean;
  readonly listener: ListenerSettings;
  readonly shared: Shared;
  /** The base URL for links: auto origin, else configured, else `http://host:port`. */
  readonly baseUrl: string;
  /** First value of a header, like Python `headers.get`. */
  readonly header: (name: string) => string | undefined;
  /** Every value of a header, in order. */
  readonly headerAll: (name: string) => ReadonlyArray<string>;
  /** Read exactly `length` bytes of the body, failing when the stream ends first. */
  readonly readBody: (length: number) => Effect.Effect<Uint8Array, BodyReadError>;
  /**
   * The request body as a stream, for a route that must not buffer it (a blob upload). A route
   * reads either this or `readBody`, never both. A host that cannot stream leaves it unset.
   */
  readonly bodyStream?: ReadableStream<Uint8Array> | undefined;
  /** The source IP: the last `X-Forwarded-For` on a trusted loopback proxy, else the peer. */
  readonly sourceIp: string;
  /** True when more than one `Tailscale-User-Login` header came in. */
  readonly duplicateTailscaleLogin: boolean;
}

export const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A bodiless reply. */
export const empty = (status: number, headers: ReadonlyArray<Header> = []): Reply => ({
  status,
  headers,
});

/** End the route with `reply`. */
export const stop = (reply: Reply): Effect.Effect<never, Early> =>
  Effect.fail(new Early({ reply }));
