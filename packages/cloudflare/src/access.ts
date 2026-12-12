/**
 * Cloudflare Access sign-in. Access signs the request with a team key and sends the token in
 * `Cf-Access-Jwt-Assertion`. The Worker checks the signature, the issuer (`https://<team>`), the
 * audience (the application's AUD tag) and the expiry. A person's token carries `email`. A service
 * token carries `common_name`, the token's client id, and no email.
 *
 * The result maps to the login that the server already trusts from Tailscale: the Worker sets
 * `Tailscale-User-Login` itself after a good check, and drops any such header from the client.
 * A request with no Access token, or a bad one, has no login, so only an API key can write.
 */
import {
  Cache,
  Clock,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { HttpClient } from "effect/http";
import { Jwks, Jwt } from "effect/jose";
import type { AccessSettings } from "./env.ts";

/** Who Access says is calling. */
export interface AccessIdentity {
  /** The login to hand to the server: an email, or `<client-id>@service-token`. */
  readonly login: string;
  /** The display name. */
  readonly name: string;
  readonly kind: "user" | "service";
}

const KEYS_TTL = Duration.minutes(10);
const REFRESH_FLOOR_MS = 60_000;
const MAX_TOKEN_LENGTH = 16 * 1024;
const CERTS_PATH = "/cdn-cgi/access/certs";
const MAX_KEY_BYTES = 256 * 1024;

const decodeKeys = Schema.decodeUnknownOption(Jwks.KeySet);
const Claims = Schema.JsonObject;

interface Loaded {
  readonly service: Jwks.Jwks["Service"];
  readonly at: number;
}

const signatureLayer: Layer.Layer<Signature.Signature> = Signature.layerWebCrypto.pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);

/** A verifier for one Access application. */
export interface AccessVerifier {
  readonly verify: (token: string) => Effect.Effect<AccessIdentity | undefined>;
}

const cleanLogin = (value: unknown): string | undefined =>
  Predicate.isString(value) && /^[\x21-\x7e]{1,254}$/u.test(value)
    ? value.toLowerCase()
    : undefined;

/** Build the verifier. It fetches the team keys on first use and keeps them for ten minutes. */
export const makeAccessVerifier = (
  settings: AccessSettings,
): Effect.Effect<AccessVerifier, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const signature = yield* Signature.Signature.pipe(Effect.provide(signatureLayer));
    const issuer = `https://${settings.team}`;

    const loadKeys = Effect.gen(function* () {
      const response = yield* http.get(`${issuer}${CERTS_PATH}`);
      const length = Number(response.headers["content-length"] ?? 0);
      if (response.status !== 200 || length > MAX_KEY_BYTES) {
        return yield* Effect.fail("keys");
      }
      const document = yield* response.json;
      const keys = Predicate.hasProperty(document, "keys") ? document.keys : undefined;
      const decoded = decodeKeys({ keys: Array.isArray(keys) ? keys : [] });
      if (Option.isNone(decoded)) {
        return yield* Effect.fail("keys");
      }
      const service = yield* Jwks.makeLocal(decoded.value);
      return { service, at: yield* Clock.currentTimeMillis } satisfies Loaded;
    }).pipe(Effect.mapError(() => "keys" as const));

    const cache = yield* Cache.makeWith<"keys", Loaded, "keys">(() => loadKeys, {
      capacity: 1,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? KEYS_TTL : Duration.seconds(5)),
    });

    const check = (loaded: Loaded, token: string) =>
      Jwt.verifyWithKeySet(Claims, token, {
        algorithms: ["RS256"],
        issuer,
        audience: settings.audience,
        clockTolerance: Duration.seconds(30),
        requiredClaims: ["exp", "iss", "aud"],
      }).pipe(
        Effect.provideService(Jwks.Jwks, loaded.service),
        Effect.provideService(Signature.Signature, signature),
      );

    const identityOf = (
      claims: Readonly<Record<string, Schema.Json>>,
    ): AccessIdentity | undefined => {
      const email = cleanLogin(claims["email"]);
      if (email !== undefined) {
        return { login: email, name: email, kind: "user" };
      }
      const client = cleanLogin(claims["common_name"]);
      return client === undefined
        ? undefined
        : { login: `${client}@service-token`, name: `service token ${client}`, kind: "service" };
    };

    const verify = (token: string): Effect.Effect<AccessIdentity | undefined> =>
      Effect.gen(function* () {
        if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
          return undefined;
        }
        const loaded = yield* Cache.get(cache, "keys");
        const first = yield* Effect.result(check(loaded, token));
        if (Result.isSuccess(first)) {
          return identityOf(first.success.claims);
        }
        // A new key may have rotated in: refresh once, at most once a minute.
        const now = yield* Clock.currentTimeMillis;
        if (now - loaded.at < REFRESH_FLOOR_MS) {
          return undefined;
        }
        yield* Cache.invalidate(cache, "keys");
        const fresh = yield* Cache.get(cache, "keys");
        const second = yield* Effect.result(check(fresh, token));
        return Result.isSuccess(second) ? identityOf(second.success.claims) : undefined;
      }).pipe(Effect.catch(() => Effect.succeed(undefined)));

    return { verify };
  });
