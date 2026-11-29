import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Layer, Schema, Scope } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  BACKCHANNEL_LOGOUT_EVENT,
  OIDC_MAX_RESPONSE_BYTES,
  OidcClient,
  OidcError,
  OidcTransport,
  groupsFromClaim,
  isPublicAddress,
  oidcAccountId,
  pkceChallenge,
  urlOrigin,
} from "../src/oidc.ts";
import type { OidcConfig } from "../src/oidc.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const LAUNCHER = join(import.meta.dirname, "support", "py_idp_server.py");

// --- Address and URL rules -----------------------------------------------------------------------

describe("oidc address rules", () => {
  it("accepts global unicast addresses", () => {
    for (const address of [
      "8.8.8.8",
      "1.1.1.1",
      "93.184.216.34",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.0.1",
      "172.32.0.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "[2606:4700:4700::1111]",
      "::ffff:8.8.8.8",
    ]) {
      assert.isTrue(isPublicAddress(address), address);
    }
  });

  it("rejects private, loopback, link-local, CGNAT, mapped and reserved addresses", () => {
    for (const address of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "100.100.100.100",
      "100.127.255.255",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "192.0.2.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "[::1]",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:100.64.0.1",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "64:ff9b::7f00:1",
      "2002:7f00:1::1",
      "not an address",
      "",
      "999.1.1.1",
      "1.2.3",
    ]) {
      assert.isFalse(isPublicAddress(address), address);
    }
  });

  it("computes origins like the Python server", () => {
    assert.strictEqual(urlOrigin("https://Idp.Example.test/a?b#c"), "https://idp.example.test:443");
    assert.strictEqual(urlOrigin("http://127.0.0.1:8080/x"), "http://127.0.0.1:8080");
    assert.strictEqual(urlOrigin("https://idp.example.test:443/"), "https://idp.example.test:443");
    assert.strictEqual(urlOrigin("not a url"), "");
    assert.notStrictEqual(
      urlOrigin("https://idp.example.test/"),
      urlOrigin("https://idp.example.test:8443/"),
    );
  });

  it("derives PKCE challenges and account IDs", () => {
    // The RFC 7636 appendix B vector.
    assert.strictEqual(
      pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    assert.strictEqual(oidcAccountId("https://i", "s1").length, 32);
    assert.notStrictEqual(oidcAccountId("https://i", "s1"), oidcAccountId("https://i", "s2"));
    assert.notStrictEqual(oidcAccountId("https://i", "s1"), oidcAccountId("https://j", "s1"));
  });

  it("reads group claims", () => {
    assert.isUndefined(groupsFromClaim(undefined));
    assert.isUndefined(groupsFromClaim(null));
    assert.deepStrictEqual(groupsFromClaim("a"), ["a"]);
    assert.deepStrictEqual(groupsFromClaim(["a", 1, "b"]), ["a", "b"]);
    assert.deepStrictEqual(groupsFromClaim(5), []);
    assert.strictEqual(groupsFromClaim(Array.from({ length: 300 }, () => "g"))?.length, 256);
  });
});

// --- Transport rules that need no server ---------------------------------------------------------

const transportKind = (url: string, allowPrivate = false) =>
  Effect.gen(function* () {
    const transport = yield* OidcTransport;
    return (yield* Effect.flip(transport.fetch(url))).kind;
  }).pipe(Effect.provide(OidcTransport.layerNode({ allowPrivate, timeoutMs: 2_000 })));

describe("oidc transport", () => {
  it.live("refuses private address literals before it connects", () =>
    Effect.gen(function* () {
      for (const url of [
        "https://127.0.0.1/",
        "https://10.1.2.3/x",
        "https://100.64.0.9/",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/",
        "https://[::ffff:127.0.0.1]/",
        "https://[::ffff:100.64.0.1]/",
      ]) {
        assert.strictEqual(yield* transportKind(url), "address", url);
      }
    }),
  );

  it.live("refuses a host name that resolves to a private address", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* transportKind("https://localhost:9/"), "address");
    }),
  );

  it.live("refuses plain HTTP and bad endpoint URLs", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* transportKind("http://example.test/"), "scheme");
      assert.strictEqual(yield* transportKind("ftp://example.test/"), "endpoint");
      assert.strictEqual(yield* transportKind("https://user:pw@example.test/"), "endpoint");
      assert.strictEqual(yield* transportKind("https://example.test/#frag"), "endpoint");
      assert.strictEqual(yield* transportKind("nonsense"), "endpoint");
    }),
  );

  it.live("rejects bad issuer configuration", () =>
    Effect.gen(function* () {
      const build = (config: Partial<OidcConfig>) =>
        Layer.build(
          OidcClient.layerNode({
            issuer: "https://idp.example.test",
            clientId: "c",
            clientSecret: "s",
            ...config,
          }),
        ).pipe(Effect.scoped, Effect.flip);
      assert.strictEqual((yield* build({ issuer: "http://idp.example.test" })).kind, "config");
      assert.strictEqual((yield* build({ issuer: "https://idp.example.test?x=1" })).kind, "config");
      assert.strictEqual((yield* build({ issuer: "https://u:p@idp.example.test" })).kind, "config");
      assert.strictEqual((yield* build({ issuer: "nonsense" })).kind, "config");
      assert.strictEqual((yield* build({ clientSecret: "" })).kind, "config");
    }),
  );
});

// --- Live tests against tests/fake_idp.py --------------------------------------------------------

const pythonCandidates = (): ReadonlyArray<string> => [
  ...(process.env["PRESSBED_PYTHON"] === undefined ? [] : [process.env["PRESSBED_PYTHON"]]),
  join(REPO_ROOT, ".venv", "bin", "python"),
  "python3",
];

const findPython = (): string => {
  const found = pythonCandidates().find(
    (candidate) =>
      (candidate === "python3" || existsSync(candidate)) &&
      spawnSync(candidate, ["-I", "-c", "import jwt, cryptography"]).status === 0,
  );
  assert.isDefined(
    found,
    "the OIDC test needs Python with PyJWT and cryptography; set PRESSBED_PYTHON or run `uv sync`",
  );
  return found ?? "python3";
};

const Ready = Schema.Struct({
  issuer: Schema.String,
  kid: Schema.String,
  client_id: Schema.String,
  client_secret: Schema.String,
});
const TokenReply = Schema.Struct({ token: Schema.String });
const AuthorizeReply = Schema.Struct({
  status: Schema.Finite,
  location: Schema.NullOr(Schema.String),
});
const StateReply = Schema.Struct({
  requests: Schema.Array(Schema.String),
  token_requests: Schema.Array(
    Schema.Struct({
      form: Schema.Record(Schema.String, Schema.String),
      authorization: Schema.NullOr(Schema.String),
    }),
  ),
});
const decodeReady = Schema.decodeUnknownSync(Schema.fromJsonString(Ready));
const decodeToken = Schema.decodeUnknownSync(Schema.fromJsonString(TokenReply));
const decodeAuthorize = Schema.decodeUnknownSync(Schema.fromJsonString(AuthorizeReply));
const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(StateReply));
const encodeCommand = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

interface Idp {
  readonly issuer: string;
  readonly kid: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly send: (command: Schema.Json) => Effect.Effect<string>;
  readonly token: (command: Schema.Json) => Effect.Effect<string>;
}

const startIdp: Effect.Effect<Idp, never, Scope.Scope> = Effect.acquireRelease(
  Effect.promise(async () => {
    const child = spawn(findPython(), ["-I", LAUNCHER, REPO_ROOT], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async (): Promise<string> => (await lines.next()).value ?? "";
    const ready = decodeReady(await read());
    const send = (command: Schema.Json) =>
      Effect.promise(async () => {
        child.stdin.write(`${encodeCommand(command)}\n`);
        return read();
      });
    return {
      child,
      idp: {
        issuer: ready.issuer,
        kid: ready.kid,
        clientId: ready.client_id,
        clientSecret: ready.client_secret,
        send,
        token: (command) => Effect.map(send(command), (line) => decodeToken(line).token),
      } satisfies Idp,
    };
  }),
  ({ child }) => Effect.sync(() => child.kill()),
).pipe(Effect.map(({ idp }) => idp));

const clientFor = (idp: Idp, extra: Partial<OidcConfig> = {}) =>
  Layer.build(
    OidcClient.layerNode({
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      allowPrivate: true,
      ...extra,
    }),
  ).pipe(Effect.map((context) => Context.get(context, OidcClient)));

// oxlint-disable-next-line executor/no-unknown-error-message -- the parameter is a typed OidcError
const messageOf = (error: OidcError): string => error.message;

const REDIRECT_URI = "https://app.example.test/callback";
const VERIFIER = "v".repeat(64);

const now = () => Math.floor(Date.now() / 1000);

describe("oidc against the Python fake IdP", () => {
  it.live("signs in with code, PKCE and nonce, then reads userinfo", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      const client = yield* clientFor(idp);
      yield* idp.send({
        op: "claims",
        claims: { sub: "user-7", email: "u7@example.test", groups: ["staff"] },
        userinfo: { name: "Seven" },
      });
      const metadata = yield* client.metadata;
      assert.strictEqual(metadata.tokenEndpoint, `${idp.issuer}/token`);
      const url = yield* client.authorizationUrl({
        state: "state 1",
        nonce: "nonce-1",
        challenge: pkceChallenge(VERIFIER),
        redirectUri: REDIRECT_URI,
      });
      assert.isTrue(url.startsWith(`${idp.issuer}/authorize?response_type=code&client_id=`));
      assert.include(url, "scope=openid+profile+email+groups");
      assert.include(url, "state=state+1");
      assert.include(url, "redirect_uri=https%3A%2F%2Fapp.example.test%2Fcallback");
      assert.include(url, "code_challenge_method=S256");
      const hop = decodeAuthorize(yield* idp.send({ op: "authorize", url }));
      assert.strictEqual(hop.status, 302);
      const location = new URL(hop.location ?? "");
      assert.strictEqual(location.searchParams.get("state"), "state 1");
      const code = location.searchParams.get("code") ?? "";
      const tokens = yield* client.exchange(code, VERIFIER, REDIRECT_URI);
      const claims = yield* client.verifyIdToken(tokens["id_token"], "nonce-1");
      assert.strictEqual(claims["sub"], "user-7");
      assert.deepStrictEqual(claims["groups"], ["staff"]);
      const info = yield* client.userinfo(String(tokens["access_token"]), "user-7");
      assert.strictEqual(info["name"], "Seven");
      const state = decodeState(yield* idp.send({ op: "state" }));
      const request = state.token_requests[0];
      assert.strictEqual(request?.form["grant_type"], "authorization_code");
      assert.strictEqual(request?.form["code_verifier"], VERIFIER);
      assert.strictEqual(
        request?.authorization,
        `Basic ${Buffer.from(`${idp.clientId}:${idp.clientSecret}`).toString("base64")}`,
      );
      // A reused code and a wrong verifier are the identity provider's refusals.
      const reused = yield* Effect.flip(client.exchange(code, VERIFIER, REDIRECT_URI));
      assert.strictEqual(reused.kind, "status");
    }).pipe(Effect.scoped),
  );

  it.live("rejects a code exchanged with the wrong PKCE verifier", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      const client = yield* clientFor(idp);
      const url = yield* client.authorizationUrl({
        state: "s",
        nonce: "n",
        challenge: pkceChallenge(VERIFIER),
        redirectUri: REDIRECT_URI,
      });
      const hop = decodeAuthorize(yield* idp.send({ op: "authorize", url }));
      const code = new URL(hop.location ?? "").searchParams.get("code") ?? "";
      const failure = yield* Effect.flip(client.exchange(code, "w".repeat(64), REDIRECT_URI));
      assert.strictEqual(failure.kind, "status");
    }).pipe(Effect.scoped),
  );

  it.live("checks nonce, audience, issuer, authorized party, expiry and skew", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      const client = yield* clientFor(idp);
      const issue = (overrides: Schema.Json = {}, nonce = "n1") =>
        idp.token({ op: "id_token", nonce, overrides });
      const verdict = (token: string, nonce = "n1") =>
        client.verifyIdToken(token, nonce).pipe(
          Effect.map(() => "ok"),
          Effect.catch((error) => Effect.succeed(messageOf(error))),
        );

      assert.strictEqual(yield* verdict(yield* issue()), "ok");
      assert.include(yield* verdict(yield* issue(), "other"), "nonce");
      assert.include(yield* verdict(yield* issue({ aud: "someone-else" })), "invalid");
      assert.include(yield* verdict(yield* issue({ iss: `${idp.issuer}/x` })), "invalid");
      assert.include(
        yield* verdict(yield* issue({ aud: [idp.clientId, "b"] })),
        "authorized party",
      );
      assert.strictEqual(
        yield* verdict(yield* issue({ aud: [idp.clientId, "b"], azp: idp.clientId })),
        "ok",
      );
      assert.include(yield* verdict(yield* issue({ azp: "someone-else" })), "authorized party");
      assert.include(yield* verdict(yield* issue({ sub: "" })), "subject");
      assert.include(yield* verdict(yield* issue({ sub: "s".repeat(256) })), "subject");
      // Thirty seconds of clock skew are fine. A minute is not.
      assert.strictEqual(yield* verdict(yield* issue({ exp: now() - 20 })), "ok");
      assert.include(yield* verdict(yield* issue({ exp: now() - 90 })), "invalid");
      assert.strictEqual(yield* verdict(yield* issue({ iat: now() + 20, exp: now() + 300 })), "ok");
      assert.include(yield* verdict(yield* issue({ iat: now() + 120, exp: now() + 400 })), "iat");
      assert.include(yield* verdict(yield* issue({ exp: null })), "invalid");
      assert.include(yield* verdict(yield* issue({ iat: null })), "invalid");
      assert.include(yield* verdict(yield* issue({ nonce: null }), "n1"), "nonce");
      assert.include(yield* verdict("not-a-jwt"), "invalid");
      assert.include(yield* verdict("a".repeat(20_000)), "too large");
    }).pipe(Effect.scoped),
  );

  it.live("accepts the allowed algorithms and refuses the rest", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      const client = yield* clientFor(idp);
      const claims = {
        iss: idp.issuer,
        aud: idp.clientId,
        sub: "u",
        nonce: "n",
        iat: now(),
        exp: now() + 300,
      };
      const verdict = (token: string) =>
        client.verifyIdToken(token, "n").pipe(
          Effect.map(() => "ok"),
          Effect.catch((error) => Effect.succeed(messageOf(error))),
        );
      const signed = (extra: Record<string, Schema.Json>) =>
        idp.token({ op: "sign", claims, ...extra });
      assert.strictEqual(yield* verdict(yield* signed({ algorithm: "RS256" })), "ok");
      assert.include(yield* verdict(yield* signed({ algorithm: "RS512" })), "invalid");
      assert.include(yield* verdict(yield* signed({ algorithm: "PS384" })), "invalid");
      assert.include(yield* verdict(yield* idp.token({ op: "alg_none", claims })), "invalid");
      // A different key under the same key ID has a bad signature.
      assert.include(yield* verdict(yield* signed({ other_key: true })), "invalid");
      // A key ID that the set does not have, while the set is fresh, has no key.
      assert.include(yield* verdict(yield* signed({ headers: { kid: "unknown" } })), "invalid");
    }).pipe(Effect.scoped),
  );

  it.effect("refreshes the key set for a new key, but not more than once a minute", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      const idp = yield* startIdp;
      const client = yield* clientFor(idp);
      const verdict = (nonce: string) =>
        idp.token({ op: "id_token", nonce, overrides: {} }).pipe(
          Effect.flatMap((token) => client.verifyIdToken(token, nonce)),
          Effect.map(() => "ok"),
          Effect.catch((error) => Effect.succeed(messageOf(error))),
        );
      assert.strictEqual(yield* verdict("a"), "ok");
      yield* idp.send({ op: "rotate", kid: "key-2" });
      // The key set is seconds old: the floor stops a refresh.
      assert.include(yield* verdict("b"), "invalid");
      const before = decodeState(yield* idp.send({ op: "state" })).requests.filter(
        (path) => path === "/jwks",
      ).length;
      assert.strictEqual(before, 1);
      yield* TestClock.adjust("61 seconds");
      assert.strictEqual(yield* verdict("c"), "ok");
      const after = decodeState(yield* idp.send({ op: "state" })).requests.filter(
        (path) => path === "/jwks",
      ).length;
      assert.strictEqual(after, 2);
    }).pipe(Effect.scoped),
  );

  it.live("caches discovery and keys across sign-ins", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      const client = yield* clientFor(idp);
      for (const nonce of ["a", "b", "c"]) {
        const token = yield* idp.token({ op: "id_token", nonce, overrides: {} });
        yield* client.verifyIdToken(token, nonce);
      }
      const { requests } = decodeState(yield* idp.send({ op: "state" }));
      assert.strictEqual(
        requests.filter((path) => path.endsWith("openid-configuration")).length,
        1,
      );
      assert.strictEqual(requests.filter((path) => path === "/jwks").length, 1);
    }).pipe(Effect.scoped),
  );

  it.live("verifies back-channel logout tokens", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      const client = yield* clientFor(idp);
      const verdict = (token: string) =>
        client.verifyLogoutToken(token).pipe(
          Effect.map((claims) => String(claims["sub"] ?? claims["sid"])),
          Effect.catch((error) => Effect.succeed(messageOf(error))),
        );
      assert.strictEqual(yield* verdict(yield* idp.token({ op: "logout_token" })), "user-1");
      assert.strictEqual(
        yield* verdict(
          yield* idp.token({ op: "logout_token", overrides: { sub: null, sid: "S" } }),
        ),
        "S",
      );
      assert.include(
        yield* verdict(yield* idp.token({ op: "logout_token", overrides: { nonce: "x" } })),
        "nonce",
      );
      assert.include(
        yield* verdict(yield* idp.token({ op: "logout_token", overrides: { events: {} } })),
        "event",
      );
      assert.include(
        yield* verdict(yield* idp.token({ op: "logout_token", overrides: { sub: null } })),
        "sub or sid",
      );
      assert.include(
        yield* verdict(yield* idp.token({ op: "logout_token", overrides: { jti: null } })),
        "invalid",
      );
      assert.include(
        yield* verdict(yield* idp.token({ op: "logout_token", overrides: { aud: "other" } })),
        "invalid",
      );
      assert.include(BACKCHANNEL_LOGOUT_EVENT, "backchannel-logout");
    }).pipe(Effect.scoped),
  );

  it.live("refuses unsafe discovery answers", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      const fresh = (mode: string) =>
        Effect.gen(function* () {
          yield* idp.send({ op: "mode", mode });
          const client = yield* clientFor(idp, { timeoutMs: 2_000 });
          return yield* Effect.flip(client.metadata);
        });
      assert.strictEqual((yield* fresh("redirect")).kind, "redirect");
      assert.strictEqual((yield* fresh("wrong-issuer")).kind, "discovery");
      assert.strictEqual((yield* fresh("cross-origin")).kind, "discovery");
      const large = yield* fresh("large");
      assert.strictEqual(large.kind, "too-large");
      assert.isAbove(1024 * 1024, OIDC_MAX_RESPONSE_BYTES);
      // A failure is not cached: the same client succeeds once the answer is good.
      yield* idp.send({ op: "mode", mode: "redirect" });
      const client = yield* clientFor(idp, { timeoutMs: 2_000 });
      assert.strictEqual((yield* Effect.flip(client.metadata)).kind, "redirect");
      yield* idp.send({ op: "mode", mode: "normal" });
      assert.strictEqual((yield* client.metadata).jwksUri, `${idp.issuer}/jwks`);
    }).pipe(Effect.scoped),
  );

  it.live("does not wait forever for a slow identity provider", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      const client = yield* clientFor(idp, { timeoutMs: 400 });
      const failure = yield* Effect.flip(client.fetchJson(`${idp.issuer}/slow`));
      assert.strictEqual(failure.kind, "timeout");
    }).pipe(Effect.scoped),
  );

  it.live("keeps every request on the issuer origin", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      const client = yield* clientFor(idp);
      const failure = yield* Effect.flip(client.fetchJson("https://keys.example.test/jwks"));
      assert.strictEqual(failure.kind, "origin");
      const missing = yield* Effect.flip(client.fetchJson(`${idp.issuer}/nowhere`));
      assert.strictEqual(missing.kind, "status");
    }).pipe(Effect.scoped),
  );

  it.live("refuses a loopback issuer unless private addresses are allowed", () =>
    Effect.gen(function* () {
      const idp = yield* startIdp;
      // `http` and a loopback address are both refused in the strict default.
      const strict = yield* Layer.build(
        OidcClient.layerNode({
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(strict.kind, "config");
    }).pipe(Effect.scoped),
  );
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// --- Transport and key-set behaviour with scripted answers ----------------------------------------

describe("oidc with scripted answers", () => {
  it.effect("sends the token request with the caller's content type", () =>
    Effect.gen(function* () {
      const seen: Array<string | undefined> = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          seen.push(request.headers["content-type"]);
          return HttpClientResponse.fromWeb(request, new Response("{}"));
        }),
      );
      const transport = yield* OidcTransport.pipe(
        Effect.provide(
          OidcTransport.layer().pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
        ),
      );
      yield* transport.fetch("https://idp.example.test/token", {
        method: "POST",
        body: "grant_type=authorization_code",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      assert.deepStrictEqual(seen, ["application/x-www-form-urlencoded"]);
    }),
  );

  const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64url");
  const ISSUER = "https://idp.example.test";

  const makeSigner = Effect.promise(async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const sign = async (kid: string, nonce: string): Promise<string> => {
      const at = Math.floor(Date.now() / 1000);
      const head = b64(encodeJson({ alg: "RS256", typ: "JWT", kid }));
      const body = b64(
        encodeJson({ iss: ISSUER, aud: "c", sub: "u", nonce, iat: at, exp: at + 300 }),
      );
      const bytes = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        pair.privateKey,
        new TextEncoder().encode(`${head}.${body}`),
      );
      return `${head}.${body}.${Buffer.from(bytes).toString("base64url")}`;
    };
    return { jwk: { ...jwk, kid: "k1", use: "sig", alg: "RS256" }, sign };
  });

  it.effect("keeps the working key set when a refresh fails, and throttles retries", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      const signer = yield* makeSigner;
      const calls = { jwks: 0 };
      const transport = OidcTransport.of({
        fetch: (url) =>
          Effect.gen(function* () {
            const body = (value: unknown) => ({
              status: 200,
              body: new TextEncoder().encode(encodeJson(value)),
            });
            if (url.endsWith("/.well-known/openid-configuration")) {
              return body({
                issuer: ISSUER,
                authorization_endpoint: `${ISSUER}/authorize`,
                token_endpoint: `${ISSUER}/token`,
                jwks_uri: `${ISSUER}/jwks`,
              });
            }
            calls.jwks += 1;
            if (calls.jwks === 1) {
              return body({ keys: [signer.jwk] });
            }
            return yield* new OidcError({ kind: "status", message: "the key set is down" });
          }),
      });
      const context = yield* Layer.build(
        OidcClient.layer({ issuer: ISSUER, clientId: "c", clientSecret: "s" }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(OidcTransport, transport),
              Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
            ),
          ),
        ),
      );
      const client = Context.get(context, OidcClient);
      const verdict = (kid: string) =>
        Effect.promise(() => signer.sign(kid, "n")).pipe(
          Effect.flatMap((token) => client.verifyIdToken(token, "n")),
          Effect.map(() => "ok"),
          Effect.catch((error) => Effect.succeed(error.kind)),
        );
      assert.strictEqual(yield* verdict("k1"), "ok");
      assert.strictEqual(calls.jwks, 1);
      // An unknown key ID inside the first minute does not fetch.
      assert.strictEqual(yield* verdict("k2"), "token");
      assert.strictEqual(calls.jwks, 1);
      yield* TestClock.adjust("61 seconds");
      // After the floor, an unknown key ID tries once. The fetch fails with its own error kind.
      assert.strictEqual(yield* verdict("k2"), "status");
      assert.strictEqual(calls.jwks, 2);
      // The failed attempt starts a new floor, so a second unknown key ID does not fetch.
      assert.strictEqual(yield* verdict("k2"), "token");
      assert.strictEqual(calls.jwks, 2);
      // The old key set still works: the failed refresh did not evict it.
      assert.strictEqual(yield* verdict("k1"), "ok");
      assert.strictEqual(calls.jwks, 2);
      yield* TestClock.adjust("61 seconds");
      assert.strictEqual(yield* verdict("k2"), "status");
      assert.strictEqual(calls.jwks, 3);
    }).pipe(Effect.scoped),
  );
});
