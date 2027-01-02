/**
 * OpenID Connect relying party. A port of `OIDCClient` and its helpers in `tailplan_server.py`.
 *
 * Discovery and key fetches run at the first sign-in. Each fetch stays on the issuer origin, never
 * follows a redirect, connects only to a vetted address, and has a size and a time limit. Tokens go
 * through `effect/jose`: no outside JWT library.
 */
import { NodeHttpClient } from "@effect/platform-node";
import {
  Cache,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { JoseError, Jwks, Jwt } from "effect/jose";
import * as OAuth from "oauth4webapi";
import { createHash, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import type { LookupFunction } from "node:net";
import { pyQuote } from "./html-rewriters.ts";

export const OIDC_ALGORITHMS = ["RS256", "PS256", "ES256", "ES384", "EdDSA"] as const;
export const OIDC_CLOCK_SKEW_SECONDS = 30;
export const OIDC_MAX_RESPONSE_BYTES = 512 * 1024;
export const OIDC_HTTP_TIMEOUT_MS = 5_000;
export const OIDC_JWKS_TTL_SECONDS = 3600;
export const OIDC_JWKS_REFRESH_FLOOR_SECONDS = 60;
export const OIDC_DEFAULT_SCOPES = "openid profile email groups";
export const BACKCHANNEL_LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";
const MAX_TOKEN_LENGTH = 16_384;
const MAX_SUBJECT_LENGTH = 255;

// --- Errors --------------------------------------------------------------------------------------

export const OIDC_ERROR_KINDS = [
  "config",
  "endpoint",
  "scheme",
  "origin",
  "address",
  "redirect",
  "too-large",
  "timeout",
  "transport",
  "status",
  "json",
  "discovery",
  "key",
  "token",
] as const;

/** The identity provider sent an unsafe, invalid or failed answer. `kind` tells the cases apart. */
export class OidcError extends Schema.TaggedError<OidcError>()("OidcError", {
  kind: Schema.Literals(OIDC_ERROR_KINDS),
  message: Schema.String,
}) {}

const isOidcError = Schema.is(OidcError);

const fail = (kind: (typeof OIDC_ERROR_KINDS)[number], message: string): OidcError =>
  new OidcError({ kind, message });

// --- Addresses -----------------------------------------------------------------------------------

const OCTET = /^(?:[01]?\d?\d|2[0-4]\d|25[0-5])$/u;

const parseV4 = (text: string): number | undefined => {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every((part) => OCTET.test(part))) return undefined;
  return parts.reduce((sum, part) => sum * 256 + Number(part), 0);
};

/** IPv4 ranges that are not globally routable, with the Tailscale CGNAT block `100.64.0.0/10`. */
const NON_GLOBAL_V4 = (
  "0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 " +
  "192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 " +
  "224.0.0.0/4 240.0.0.0/4"
)
  .split(" ")
  .map((cidr) => {
    const [base = "", bits = ""] = cidr.split("/");
    return [parseV4(base) ?? 0, Number(bits)] as const;
  });

const publicV4 = (value: number): boolean =>
  !NON_GLOBAL_V4.some(
    ([base, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)),
  );

/** The eight 16-bit groups of an IPv6 address, or undefined when the text is not one. */
const parseV6 = (input: string): ReadonlyArray<number> | undefined => {
  const text = input.split("%", 1)[0] ?? "";
  if (isIP(text) !== 6) return undefined;
  let head = text;
  let tail: ReadonlyArray<number> = [];
  const dot = text.lastIndexOf(".");
  if (dot !== -1) {
    const colon = text.lastIndexOf(":");
    const embedded = parseV4(text.slice(colon + 1));
    if (embedded === undefined) return undefined;
    head = `${text.slice(0, colon + 1)}0:0`;
    tail = [Math.floor(embedded / 65_536), embedded % 65_536];
  }
  const [left = "", right, ...rest] = head.split("::");
  if (rest.length > 0) return undefined;
  const groups = (part: string): ReadonlyArray<number> =>
    part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16));
  const first = groups(left);
  const second = right === undefined ? [] : groups(right);
  const fill = right === undefined ? 0 : 8 - first.length - second.length;
  const all = [...first, ...Array.from({ length: Math.max(fill, 0) }, () => 0), ...second];
  if (all.length !== 8) return undefined;
  all.splice(6, tail.length, ...tail);
  return all;
};

const publicV6 = (g: ReadonlyArray<number>): boolean => {
  const at = (index: number): number => g[index] ?? 0;
  const zeros = (from: number, to: number): boolean =>
    g.slice(from, to).every((group) => group === 0);
  const embeddedV4 = at(6) * 65_536 + at(7);
  if (zeros(0, 5) && at(5) === 0xffff) return publicV4(embeddedV4);
  if (at(0) === 0x64 && at(1) === 0xff9b && zeros(2, 6)) return publicV4(embeddedV4);
  // Only global unicast, 2000::/3, and not its reserved, documentation or transition blocks.
  return (
    at(0) >> 13 === 1 &&
    !(at(0) === 0x2001 && at(1) < 0x200) &&
    !(at(0) === 0x2001 && at(1) === 0xdb8) &&
    at(0) !== 0x2002 &&
    !(at(0) === 0x3fff && at(1) < 0x1000)
  );
};

/** Port of `_public_address`: a global unicast address that is not CGNAT, mapped private or multicast. */
export const isPublicAddress = (address: string): boolean => {
  const bare = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  const asV4 = isIP(bare) === 4 ? parseV4(bare) : undefined;
  if (asV4 !== undefined) return publicV4(asV4);
  const asV6 = parseV6(bare);
  return asV6 !== undefined && publicV6(asV6);
};

const defaultPort = (url: URL): number =>
  url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);

/** Port of `url_origin`. An unparsable URL has the empty origin. */
export const urlOrigin = (url: string): string => {
  if (!URL.canParse(url)) return "";
  const parsed = new URL(url);
  return `${parsed.protocol.slice(0, -1)}://${parsed.hostname.toLowerCase()}:${defaultPort(parsed)}`;
};

// --- Pinned transport ----------------------------------------------------------------------------

const privateAddress = (): OidcError =>
  fail("address", "the identity provider resolves to a private or reserved address");

/**
 * A `dns.lookup` replacement for the connection. It resolves once, refuses the whole answer when
 * any address is private, and hands the vetted addresses to the socket. So the socket cannot dial
 * an address that was not checked, and the TLS server name stays the host name.
 */
export const guardedLookup =
  (allowPrivate: boolean): LookupFunction =>
  (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (failure, addresses) => {
      if (failure !== null) {
        callback(failure, "", 0);
      } else if (addresses.length === 0) {
        callback(transportFailure(undefined), "", 0);
      } else if (!allowPrivate && !addresses.every((entry) => isPublicAddress(entry.address))) {
        callback(privateAddress(), "", 0);
      } else if (options.all === true) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0]?.address ?? "", addresses[0]?.family ?? 4);
      }
    });
  };

export interface TransportOptions {
  readonly allowPrivate?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly userAgent?: string | undefined;
}

export interface TransportRequest {
  readonly method?: "GET" | "POST" | undefined;
  readonly body?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export interface TransportResponse {
  readonly status: number;
  readonly contentType?: string | undefined;
  readonly body: Uint8Array;
}

/** Sends one bounded request. It never follows a redirect. */
export class OidcTransport extends Context.Service<
  OidcTransport,
  {
    readonly fetch: (
      url: string,
      request?: TransportRequest,
    ) => Effect.Effect<TransportResponse, OidcError>;
  }
>()("@pressbed/core/OidcTransport") {
  /** The transport over any `HttpClient`. The client must connect through `guardedLookup`. */
  static readonly layer = (options: TransportOptions = {}) =>
    Layer.effect(OidcTransport, makeTransport(options));

  /** The transport over Node `http` and `https` with the vetted lookup. */
  static readonly layerNode = (options: TransportOptions = {}) =>
    OidcTransport.layer(options).pipe(
      Layer.provide(
        NodeHttpClient.layerNodeHttpOptions({
          lookup: guardedLookup(options.allowPrivate === true),
        }),
      ),
    );

  /**
   * The transport over `fetch`, for a runtime with no Node sockets (a Worker). Redirects stay
   * manual, so the transport still sees a 3xx and refuses it. The platform dials the host: it
   * cannot pin an address, so `checkEndpoint` still rejects IP literals and non-https endpoints.
   */
  static readonly layerFetch = (options: TransportOptions = {}) =>
    OidcTransport.layer(options).pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
    );
}

/** The `OidcError` that an outer error carries, as itself or as the cause of its `reason`. */
const oidcCause = (error: unknown): OidcError | undefined => {
  if (isOidcError(error)) return error;
  const reason = Predicate.hasProperty(error, "reason") ? error.reason : undefined;
  const cause = Predicate.hasProperty(reason, "cause") ? reason.cause : undefined;
  return isOidcError(cause) ? cause : undefined;
};

const transportFailure = (error: unknown): OidcError =>
  oidcCause(error) ?? fail("transport", "the identity provider request failed");

/** An http or https URL with a host and no credentials or fragment, or undefined. */
const plainHttpUrl = (url: string): URL | undefined => {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  return (parsed?.protocol === "https:" || parsed?.protocol === "http:") &&
    parsed.hostname !== "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.hash === ""
    ? parsed
    : undefined;
};

const checkEndpoint = Effect.fnUntraced(function* (
  url: string,
  allowPrivate: boolean,
): Effect.fn.Return<void, OidcError> {
  const parsed = plainHttpUrl(url);
  if (parsed === undefined) {
    return yield* fail("endpoint", "the identity provider sent an invalid endpoint URL");
  }
  if (parsed.protocol === "http:" && !allowPrivate) {
    return yield* fail("scheme", "identity provider endpoints must use HTTPS");
  }
  // Node does not look up an address literal, so the lookup guard never sees it.
  const literal = isIP(parsed.hostname.replace(/^\[|\]$/g, "")) !== 0;
  if (!allowPrivate && literal && !isPublicAddress(parsed.hostname)) return yield* privateAddress();
});

const makeTransport = (options: TransportOptions) =>
  Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const allowPrivate = options.allowPrivate === true;
    const timeoutMs = options.timeoutMs ?? OIDC_HTTP_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? OIDC_MAX_RESPONSE_BYTES;
    const userAgent = options.userAgent ?? "pressbed";
    const tooLarge = () => fail("too-large", "the identity provider response is too large");

    const sendScoped = Effect.fnUntraced(function* (
      url: string,
      request: TransportRequest = {},
    ): Effect.fn.Return<TransportResponse, OidcError, Scope.Scope> {
      yield* checkEndpoint(url, allowPrivate);
      const base = HttpClientRequest.make(request.method ?? "GET")(url, {
        headers: { accept: "application/json", "user-agent": userAgent, ...request.headers },
      });
      const prepared =
        request.body === undefined
          ? base
          : HttpClientRequest.bodyText(base, request.body, request.headers?.["content-type"]);
      const response = yield* client.execute(prepared).pipe(Effect.mapError(transportFailure));
      if (response.status >= 300 && response.status < 400) {
        return yield* fail(
          "redirect",
          "the identity provider sent a redirect; Pressbed does not follow redirects",
        );
      }
      const declared = response.headers["content-length"];
      if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
        return yield* tooLarge();
      }
      const chunks: Array<Uint8Array> = [];
      let size = 0;
      yield* Stream.runForEach(response.stream, (chunk) =>
        Effect.suspend(() => {
          size += chunk.byteLength;
          if (size > maxBytes) return Effect.fail(tooLarge());
          chunks.push(chunk);
          return Effect.void;
        }),
      ).pipe(Effect.mapError(transportFailure));
      return {
        status: response.status,
        contentType: response.headers["content-type"],
        body: Buffer.concat(chunks),
      };
    });

    // The scope aborts a response body that the code leaves unread, such as a redirect.
    const send = (url: string, request?: TransportRequest) =>
      Effect.scoped(sendScoped(url, request));

    return OidcTransport.of({
      fetch: (url, request) =>
        send(url, request).pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
              Effect.fail(fail("timeout", "the identity provider did not answer in time")),
          }),
        ),
    });
  });

// --- Helpers -------------------------------------------------------------------------------------

/** Port of `groups_from_claim`. */
export const groupsFromClaim = (value: unknown): ReadonlyArray<string> | undefined => {
  if (value === undefined || value === null) return undefined;
  if (Predicate.isString(value)) return [value];
  if (Array.isArray(value)) return value.filter(Predicate.isString).slice(0, 256);
  return [];
};

/** The stable account ID of one (issuer, subject) pair. */
export const oidcAccountId = (issuer: string, subject: string): string =>
  createHash("sha256").update(`oidc:${issuer}\n${subject}`, "utf8").digest("hex").slice(0, 32);

/** The S256 PKCE challenge of a verifier. */
export const pkceChallenge = (verifier: string): string =>
  createHash("sha256").update(verifier, "utf8").digest("base64url");

/** Python `urllib.parse.urlencode` for string pairs: `quote_plus` on both sides. */
const urlencode = (pairs: ReadonlyArray<readonly [string, string]>): string =>
  pairs
    .map(
      ([key, value]) =>
        `${pyQuote(key).replaceAll("%20", "+")}=${pyQuote(value).replaceAll("%20", "+")}`,
    )
    .join("&");

const safeEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
};

const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const decodeUtf8 = (bytes: Uint8Array): Effect.Effect<string, OidcError> =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => fail("json", "the identity provider sent invalid JSON"),
  });
const decodeKey = Schema.decodeUnknownOption(Jwks.KeySet);
const JsonObjectSchema = Schema.JsonObject;

export type JsonObject = Readonly<Record<string, Schema.Json>>;

const isJsonObject = (value: unknown): value is JsonObject =>
  Predicate.isObject(value) && !Array.isArray(value);

const describeJwtError = (error: Jwt.JwtError): string => {
  if (!JoseError.isJoseError(error)) return "the token claims are invalid";
  const reason = error.reason;
  const claim = Predicate.hasProperty(reason, "claim") ? `:${String(reason.claim)}` : "";
  return `the token is invalid: ${reason.name}${claim}`;
};

// --- Client --------------------------------------------------------------------------------------

export interface OidcConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scopes?: string | undefined;
  readonly groupsClaim?: string | undefined;
  readonly allowPrivate?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly userAgent?: string | undefined;
}

export interface OidcMetadata {
  readonly introspectionEndpoint?: string | undefined;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly userinfoEndpoint?: string | undefined;
}

export interface AuthorizationRequest {
  readonly state: string;
  readonly nonce: string;
  readonly challenge: string;
  readonly redirectUri: string;
}

export interface OidcClientApi {
  readonly introspect: (
    token: string,
    resource: string,
  ) => Effect.Effect<
    {
      readonly subject: string;
      readonly issuedAt: number;
      readonly scope: "ro" | "rw";
    },
    OidcError
  >;
  readonly issuer: string;
  readonly origin: string;
  readonly clientId: string;
  readonly scopes: string;
  readonly groupsClaim: string;
  /** Fetch one endpoint on the issuer origin as a JSON object. */
  readonly fetchJson: (
    url: string,
    request?: TransportRequest,
  ) => Effect.Effect<JsonObject, OidcError>;
  readonly metadata: Effect.Effect<OidcMetadata, OidcError>;
  readonly verifyIdToken: (token: unknown, nonce: string) => Effect.Effect<JsonObject, OidcError>;
  readonly verifyLogoutToken: (token: unknown) => Effect.Effect<JsonObject, OidcError>;
  readonly authorizationUrl: (request: AuthorizationRequest) => Effect.Effect<string, OidcError>;
  readonly exchange: (
    code: string,
    verifier: string,
    redirectUri: string,
  ) => Effect.Effect<JsonObject, OidcError>;
  readonly userinfo: (accessToken: string, subject: string) => Effect.Effect<JsonObject, OidcError>;
}

interface LoadedKeys {
  readonly service: Jwks.Jwks["Service"];
  readonly at: number;
}

const USABLE_KEY_TYPES: ReadonlyArray<unknown> = ["RSA", "EC", "OKP"];

export const makeOidcClient = Effect.fnUntraced(function* (
  config: OidcConfig,
): Effect.fn.Return<OidcClientApi, OidcError, OidcTransport | Signature.Signature> {
  const transport = yield* OidcTransport;
  const signature = yield* Signature.Signature;
  const allowPrivate = config.allowPrivate === true;
  const issuerUrl = plainHttpUrl(config.issuer);
  if (issuerUrl === undefined || issuerUrl.search !== "" || /[?#]/.test(config.issuer)) {
    return yield* fail(
      "config",
      "PRESSBED_OIDC_ISSUER must be an absolute URL without credentials or query",
    );
  }
  if (issuerUrl.protocol === "http:" && !allowPrivate) {
    return yield* fail("config", "PRESSBED_OIDC_ISSUER must use HTTPS");
  }
  if (config.clientId === "" || config.clientSecret === "") {
    return yield* fail("config", "OIDC needs a client ID and a client secret");
  }
  const issuer = config.issuer;
  const origin = urlOrigin(issuer);
  const clientId = config.clientId;
  const groupsClaim =
    config.groupsClaim === undefined || config.groupsClaim === "" ? "groups" : config.groupsClaim;
  const requested = (config.scopes ?? OIDC_DEFAULT_SCOPES)
    .split(/\s+/)
    .filter((scope) => scope !== "");
  const scopeList = requested.length === 0 ? OIDC_DEFAULT_SCOPES.split(" ") : requested;
  const scopes = (scopeList.includes("openid") ? scopeList : ["openid", ...scopeList]).join(" ");

  const fetchJson = Effect.fnUntraced(function* (
    url: string,
    request?: TransportRequest,
  ): Effect.fn.Return<JsonObject, OidcError> {
    if (urlOrigin(url) !== origin) {
      return yield* fail("origin", "identity provider endpoints must share the issuer origin");
    }
    const { status, body } = yield* transport.fetch(url, request);
    if (status !== 200) {
      return yield* fail("status", `the identity provider answered HTTP ${status}`);
    }
    const text = yield* decodeUtf8(body);
    const value = yield* decodeJsonText(text).pipe(
      Effect.mapError(() => fail("json", "the identity provider sent invalid JSON")),
    );
    if (!isJsonObject(value)) {
      return yield* fail("json", "the identity provider sent a JSON value that is not an object");
    }
    return value;
  });

  const loadMetadata = Effect.fnUntraced(function* (): Effect.fn.Return<OidcMetadata, OidcError> {
    const document = yield* fetchJson(
      `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
    );
    if (document["issuer"] !== issuer) {
      return yield* fail(
        "discovery",
        "the discovery issuer does not match PRESSBED_OIDC_ISSUER exactly",
      );
    }
    for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) {
      if (!Predicate.isString(document[field])) {
        return yield* fail("discovery", `the discovery document has no ${field}`);
      }
    }
    for (const field of [
      "authorization_endpoint",
      "token_endpoint",
      "jwks_uri",
      "userinfo_endpoint",
      "introspection_endpoint",
    ]) {
      const value = document[field];
      if (
        value !== undefined &&
        value !== null &&
        (!Predicate.isString(value) || urlOrigin(value) !== origin)
      ) {
        return yield* fail("discovery", `the discovery ${field} must share the issuer origin`);
      }
    }
    const text = (field: string): string => {
      const value = document[field];
      return Predicate.isString(value) ? value : "";
    };
    const userinfo = document["userinfo_endpoint"];
    return {
      authorizationEndpoint: text("authorization_endpoint"),
      tokenEndpoint: text("token_endpoint"),
      jwksUri: text("jwks_uri"),
      userinfoEndpoint: Predicate.isString(userinfo) ? userinfo : undefined,
      introspectionEndpoint: text("introspection_endpoint") || undefined,
    };
  });

  const ttl = (exit: Exit.Exit<unknown, unknown>): Duration.Duration =>
    Exit.isSuccess(exit) ? Duration.seconds(OIDC_JWKS_TTL_SECONDS) : Duration.zero;

  const metadataCache = yield* Cache.makeWith<"metadata", OidcMetadata, OidcError>(
    () => loadMetadata(),
    { capacity: 1, timeToLive: ttl },
  );

  const loadKeys = Effect.fnUntraced(function* (): Effect.fn.Return<LoadedKeys, OidcError> {
    const metadata = yield* Cache.get(metadataCache, "metadata");
    const document = yield* fetchJson(metadata.jwksUri);
    const keys = document["keys"];
    if (!Array.isArray(keys)) return yield* fail("key", "the key set has no keys");
    const usable = keys.flatMap((key: unknown) =>
      isJsonObject(key) &&
      USABLE_KEY_TYPES.includes(key["kty"]) &&
      (key["use"] === undefined ? "sig" : key["use"]) === "sig" &&
      key["d"] === undefined
        ? Option.toArray(decodeKey({ keys: [key] })).flatMap((set) => set.keys)
        : [],
    );
    const service = yield* Jwks.makeLocal({ keys: usable });
    return { service, at: yield* Clock.currentTimeMillis };
  });

  const keysCache = yield* Cache.makeWith<"keys", LoadedKeys, OidcError>(() => loadKeys(), {
    capacity: 1,
    timeToLive: ttl,
  });
  const refreshLock = yield* Semaphore.make(1);
  let lastAttempt = 0;

  // One refresh at a time. A caller that waited reuses a set that is newer than the one it saw.
  const refreshKeys = (seenAt: number): Effect.Effect<LoadedKeys, OidcError> =>
    refreshLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Cache.getOption(keysCache, "keys");
        if (Option.isSome(current) && current.value.at > seenAt) return current.value;
        // Load aside, then swap in: a failed refresh keeps the key set that works.
        lastAttempt = yield* Clock.currentTimeMillis;
        const loaded = yield* loadKeys();
        yield* Cache.set(keysCache, "keys", loaded);
        return loaded;
      }),
    );

  const unavailable = (cause: OidcError) =>
    new JoseError.JoseError({
      reason: new JoseError.KeySetUnavailable({
        description: "the identity provider key set is unavailable",
        cause,
      }),
    });

  const jwks = Jwks.Jwks.of({
    resolve: (selection) =>
      Effect.gen(function* () {
        const loaded = yield* Cache.get(keysCache, "keys").pipe(Effect.mapError(unavailable));
        return yield* loaded.service.resolve(selection).pipe(
          Effect.catch((failure) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              if (now - Math.max(loaded.at, lastAttempt) < OIDC_JWKS_REFRESH_FLOOR_SECONDS * 1000) {
                return yield* failure;
              }
              const refreshed = yield* refreshKeys(loaded.at).pipe(Effect.mapError(unavailable));
              return yield* refreshed.service.resolve(selection);
            }),
          ),
        );
      }),
  });

  const verify = Effect.fnUntraced(function* (
    token: unknown,
    requiredClaims: ReadonlyArray<"exp" | "iat" | "iss" | "aud" | "sub" | "jti">,
  ): Effect.fn.Return<JsonObject, OidcError> {
    if (!Predicate.isString(token) || token.length > MAX_TOKEN_LENGTH) {
      return yield* fail("token", "the token is missing or too large");
    }
    const verified = yield* Jwt.verifyWithKeySet(JsonObjectSchema, token, {
      algorithms: OIDC_ALGORITHMS,
      issuer,
      audience: clientId,
      clockTolerance: Duration.seconds(OIDC_CLOCK_SKEW_SECONDS),
      requiredClaims,
    }).pipe(
      Effect.provideService(Jwks.Jwks, jwks),
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError((error) => oidcCause(error) ?? fail("token", describeJwtError(error))),
    );
    const claims = verified.claims;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const issuedAt = verified.registeredClaims.iat;
    if (issuedAt !== undefined && issuedAt > now + OIDC_CLOCK_SKEW_SECONDS) {
      return yield* fail("token", "the token is invalid: iat:future");
    }
    const audience = claims["aud"];
    const audiences = Array.isArray(audience) ? audience : [audience];
    const azp = claims["azp"];
    if ((azp !== undefined || audiences.length > 1) && azp !== clientId) {
      return yield* fail("token", "the token authorized party is not this client");
    }
    return claims;
  });

  const verifyIdToken = Effect.fnUntraced(function* (
    token: unknown,
    nonce: string,
  ): Effect.fn.Return<JsonObject, OidcError> {
    const claims = yield* verify(token, ["exp", "iat", "iss", "aud", "sub"]);
    const sent = claims["nonce"];
    if (!Predicate.isString(sent) || !safeEqual(sent, nonce)) {
      return yield* fail("token", "the token nonce does not match");
    }
    const subject = claims["sub"];
    if (!Predicate.isString(subject) || subject === "" || subject.length > MAX_SUBJECT_LENGTH) {
      return yield* fail("token", "the token subject is invalid");
    }
    return claims;
  });

  const verifyLogoutToken = Effect.fnUntraced(function* (
    token: unknown,
  ): Effect.fn.Return<JsonObject, OidcError> {
    const claims = yield* verify(token, ["iat", "iss", "aud", "jti"]);
    const events = claims["events"];
    if (!isJsonObject(events) || !Object.hasOwn(events, BACKCHANNEL_LOGOUT_EVENT)) {
      return yield* fail("token", "the logout token has no back-channel logout event");
    }
    if (Object.hasOwn(claims, "nonce")) {
      return yield* fail("token", "a logout token must not have a nonce");
    }
    if (!Predicate.isString(claims["sub"]) && !Predicate.isString(claims["sid"])) {
      return yield* fail("token", "the logout token needs sub or sid");
    }
    return claims;
  });

  const metadata = Cache.get(metadataCache, "metadata");

  const introspect = Effect.fnUntraced(function* (token: string, resource: string) {
    const { introspectionEndpoint } = yield* metadata;
    const denied = () => fail("token", "The access token is invalid or inactive.");
    if (!introspectionEndpoint || token.length > MAX_TOKEN_LENGTH) return yield* denied();
    const server = { issuer, introspection_endpoint: introspectionEndpoint };
    const client = { client_id: clientId };
    const result = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await OAuth.introspectionRequest(
          server,
          client,
          OAuth.ClientSecretBasic(config.clientSecret),
          token,
          {
            signal,
            [OAuth.allowInsecureRequests]: allowPrivate,
            additionalParameters: { token_type_hint: "access_token" },
            [OAuth.customFetch]: async (url, request) => {
              const reply = await Effect.runPromise(
                transport.fetch(url, {
                  headers: request.headers,
                  method: request.method,
                  body: request.body.toString(),
                }),
                { signal },
              );
              if (reply.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
                return Response.error();
              }
              return new Response(new Uint8Array(reply.body), {
                status: reply.status,
                headers: { "content-type": reply.contentType },
              });
            },
          },
        );
        return OAuth.processIntrospectionResponse(server, client, response);
      },
      catch: denied,
    });
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const { aud, iss, sub, iat, exp, nbf, scope } = result;
    const scopes = typeof scope === "string" ? scope.split(" ") : [];
    if (
      !result.active ||
      (iss !== undefined && iss !== issuer) ||
      result.client_id !== clientId ||
      (aud !== resource && !(Array.isArray(aud) && aud.length === 1 && aud[0] === resource)) ||
      typeof sub !== "string" ||
      !sub ||
      sub.length > MAX_SUBJECT_LENGTH ||
      typeof iat !== "number" ||
      !Number.isSafeInteger(iat) ||
      iat > now ||
      typeof exp !== "number" ||
      !Number.isSafeInteger(exp) ||
      exp <= now ||
      (nbf !== undefined && (!Number.isSafeInteger(nbf) || nbf > now)) ||
      typeof result.token_type !== "string" ||
      result.token_type.toLowerCase() !== "bearer" ||
      (result["token_use"] !== undefined && result["token_use"] !== "access_token") ||
      result.cnf !== undefined ||
      !scopes.includes("pressbed:read") ||
      scopes.some((name) => name !== "pressbed:read" && name !== "pressbed:write")
    ) {
      return yield* denied();
    }
    return {
      subject: sub,
      issuedAt: iat,
      scope: scopes.includes("pressbed:write") ? ("rw" as const) : ("ro" as const),
    };
  });

  const authorizationUrl = Effect.fnUntraced(function* (
    request: AuthorizationRequest,
  ): Effect.fn.Return<string, OidcError> {
    const { authorizationEndpoint } = yield* metadata;
    const query = urlencode([
      ["response_type", "code"],
      ["client_id", clientId],
      ["redirect_uri", request.redirectUri],
      ["scope", scopes],
      ["state", request.state],
      ["nonce", request.nonce],
      ["code_challenge", request.challenge],
      ["code_challenge_method", "S256"],
    ]);
    return authorizationEndpoint + (authorizationEndpoint.includes("?") ? "&" : "?") + query;
  });

  const exchange = Effect.fnUntraced(function* (
    code: string,
    verifier: string,
    redirectUri: string,
  ): Effect.fn.Return<JsonObject, OidcError> {
    const { tokenEndpoint } = yield* metadata;
    const credentials = `${pyQuote(clientId)}:${pyQuote(config.clientSecret)}`;
    const tokens = yield* fetchJson(tokenEndpoint, {
      method: "POST",
      body: urlencode([
        ["grant_type", "authorization_code"],
        ["code", code],
        ["redirect_uri", redirectUri],
        ["code_verifier", verifier],
      ]),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`,
      },
    });
    if (!Predicate.isString(tokens["id_token"])) {
      return yield* fail("token", "the token endpoint sent no ID token");
    }
    return tokens;
  });

  const userinfo = Effect.fnUntraced(function* (
    accessToken: string,
    subject: string,
  ): Effect.fn.Return<JsonObject, OidcError> {
    const { userinfoEndpoint } = yield* metadata;
    if (userinfoEndpoint === undefined || userinfoEndpoint === "") return {};
    const info = yield* fetchJson(userinfoEndpoint, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (info["sub"] !== subject) {
      return yield* fail("token", "the userinfo subject does not match the ID token");
    }
    return info;
  });

  return {
    issuer,
    origin,
    clientId,
    scopes,
    groupsClaim,
    fetchJson,
    introspect,
    metadata,
    verifyIdToken,
    verifyLogoutToken,
    authorizationUrl,
    exchange,
    userinfo,
  };
});

const signatureLayer = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

export class OidcClient extends Context.Service<OidcClient, OidcClientApi>()(
  "@pressbed/core/OidcClient",
) {
  /** The client over a transport and a signature service that the caller supplies. */
  static readonly layer = (config: OidcConfig) => Layer.effect(OidcClient, makeOidcClient(config));

  /** The client with the vetted Node transport and Web Crypto signatures. */
  static readonly layerNode = (config: OidcConfig) =>
    OidcClient.layer(config).pipe(
      Layer.provide(Layer.mergeAll(OidcTransport.layerNode(config), signatureLayer)),
    );

  /** The client over `fetch` and Web Crypto signatures, for a Worker. */
  static readonly layerFetch = (config: OidcConfig) =>
    OidcClient.layer(config).pipe(
      Layer.provide(Layer.mergeAll(OidcTransport.layerFetch(config), signatureLayer)),
    );
}
