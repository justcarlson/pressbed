import { describe, expect, it } from "@effect/vitest";
import { Brand, Oidc } from "@pressbed/core";
import { Audit } from "@pressbed/core/audit";
import { Effect, Layer, Schema } from "effect";
import { join } from "node:path";
import type { Ctx, Reply, Shared } from "../src/http/context.ts";
import { Early, makeWriteFence } from "../src/http/context.ts";
import { PreviewCard } from "../src/http/preview-card.ts";
import { oidcRequest } from "../src/http/routes/oidc.ts";
import { OIDC_FLOW_TTL, readSigned, signedValue } from "../src/http/security.ts";
import { purposeKey } from "../src/http/session.ts";
import { MissLimiter, RateLimiter } from "../src/store/limiters.ts";
import { AuthConfig, RBACPolicy } from "../src/store/rbac.ts";
import { Store } from "../src/store/store.ts";
import { auditCapture, BASE, storeLayer, tempDir } from "./support/harness.ts";

const SECRET = "test-session-secret";
const ISSUER = "https://idp.example.com";
const decoder = new TextDecoder();
const encoder = new TextEncoder();

interface Request {
  readonly method?: string;
  readonly target: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

const makeCtx = (shared: Shared, request: Request): Ctx => {
  const method = request.method ?? "GET";
  const [path = "/", query = ""] = request.target.split("?");
  const headers = new Map(
    Object.entries(request.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const raw = encoder.encode(request.body ?? "");
  if (request.body !== undefined) {
    headers.set("content-length", String(raw.length));
  }
  return {
    method,
    isHead: false,
    target: request.target,
    path,
    query,
    routePath: path,
    clientAddress: "127.0.0.1",
    fromLoopback: true,
    listener: {
      name: "direct",
      host: "127.0.0.1",
      port: 8080,
      trustTailscale: false,
      tailscaleViewer: false,
      ownerLogin: undefined,
      allowedLogins: new Set(),
      redirectViewBaseUrl: undefined,
      autoBaseUrl: false,
      baseUrl: BASE,
    },
    shared,
    baseUrl: BASE,
    header: (name) => headers.get(name.toLowerCase()),
    headerAll: (name) => {
      const value = headers.get(name.toLowerCase());
      return value === undefined ? [] : [value];
    },
    readBody: () => Effect.succeed(raw),
    sourceIp: "127.0.0.1",
    duplicateTailscaleLogin: false,
  };
};

interface FakeOptions {
  readonly claims?: Record<string, unknown>;
  readonly info?: Record<string, unknown>;
  readonly exchangeFails?: boolean;
  readonly logoutClaims?: Record<string, unknown>;
}

/** An identity-provider client with canned answers. */
const fakeClient = (options: FakeOptions = {}): Oidc.OidcClientApi => {
  const fail = (message: string) => Effect.fail(new Oidc.OidcError({ kind: "token", message }));
  const client: Partial<Oidc.OidcClientApi> = {
    issuer: ISSUER,
    origin: ISSUER,
    clientId: "pressbed",
    scopes: "openid profile email groups",
    groupsClaim: "groups",
    authorizationUrl: (request) =>
      Effect.succeed(
        `${ISSUER}/authorize?state=${request.state}&nonce=${request.nonce}&code_challenge=${request.challenge}`,
      ),
    exchange: () =>
      options.exchangeFails === true
        ? fail("bad code")
        : Effect.succeed({ id_token: "id-token", access_token: "access-token" }),
    verifyIdToken: () =>
      Effect.succeed(
        (options.claims ?? {
          sub: "user-1",
          email: "ada@example.com",
          email_verified: true,
          name: "Ada",
          sid: "idp-session-1",
          groups: ["team"],
        }) as never,
      ),
    userinfo: () => Effect.succeed((options.info ?? {}) as never),
    verifyLogoutToken: () =>
      options.logoutClaims === undefined
        ? fail("bad logout token")
        : Effect.succeed(options.logoutClaims as never),
  };
  return client as Oidc.OidcClientApi;
};

const policy = new RBACPolicy({
  rules: [{ match: { email: "ada@example.com" }, workspaces: { team: "editor" } }],
});

const withApp = <A, E>(
  body: (shared: Shared) => Effect.Effect<A, E, Store | Audit>,
  options: {
    readonly client?: Oidc.OidcClientApi | undefined;
    readonly modes?: ReadonlyArray<string>;
    readonly linkEmails?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const capture = auditCapture();
      const layer = Layer.merge(capture.layer, storeLayer(join(dir, "data"), capture));
      return yield* Effect.gen(function* () {
        const store = yield* Store;
        const audit = yield* Audit;
        const shared: Shared = {
          config: {
            auth: new AuthConfig({
              modes: options.modes ?? ["oidc"],
              policy,
              linkEmails: options.linkEmails ?? [],
            }),
          } as never,
          writeFence: yield* makeWriteFence(false),
          store,
          rateLimiter: yield* RateLimiter.make,
          missLimiter: yield* MissLimiter.make,
          previewCard: yield* PreviewCard.make(),
          audit,
          oidc: "client" in options ? options.client : fakeClient(),
          token: "bootstrap-token-for-tests",
          sessionSecret: SECRET,
          deviceSources: new Map(),
          buildId: "test-build-id",
        };
        return yield* body(shared);
      }).pipe(Effect.provide(layer));
    }),
  );

const run = (shared: Shared, request: Request): Effect.Effect<Reply, unknown> => {
  const ctx = makeCtx(shared, request);
  return oidcRequest(ctx, ctx.method, ctx.path).pipe(
    Effect.catchIf(
      (error): error is Early => error instanceof Early,
      (early) => Effect.succeed(early.reply),
    ),
  );
};

const header = (reply: Reply, name: string): string | undefined =>
  reply.headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

const cookies = (reply: Reply): Array<string> =>
  reply.headers.filter(([key]) => key === "Set-Cookie").map(([, value]) => value);

const bodyText = (reply: Reply): string =>
  reply.body === undefined ? "" : decoder.decode(reply.body);

const JsonBody = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Any));
const decodeBody = Schema.decodeUnknownSync(JsonBody);

/** The JSON body of a reply. */
const parseBody = (reply: Reply) => decodeBody(bodyText(reply));

/** Start the flow and return the signed flow cookie pair and its state. */
const started = (shared: Shared, next = "/connect") =>
  Effect.gen(function* () {
    const reply = yield* run(shared, { target: `/auth/oidc/start?next=${next}` });
    const flowCookie = cookies(reply)[0] ?? "";
    const pair = flowCookie.split(";")[0] ?? "";
    const flow = readSigned(
      pair.slice(Brand.OIDC_COOKIE.length + 1),
      purposeKey(makeCtx(shared, { target: "/" }), "oidc-flow"),
    );
    return { reply, flowCookie, pair, flow };
  });

describe("oidc start", () => {
  it.live("redirects to the provider with PKCE and sets the signed flow cookie", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { reply, flowCookie, flow } = yield* started(shared);
        expect(reply.status).toBe(302);
        expect(header(reply, "Cache-Control")).toBe("no-store");
        expect(header(reply, "Content-Length")).toBe("0");
        const location = new URL(header(reply, "Location") ?? "");
        expect(location.origin).toBe(ISSUER);
        expect(location.searchParams.get("state")).toBe(flow?.["state"]);
        expect(location.searchParams.get("nonce")).toBe(flow?.["nonce"]);
        expect(location.searchParams.get("code_challenge")).toBe(
          Oidc.pkceChallenge(String(flow?.["verifier"])),
        );
        expect(flow?.["next"]).toBe("/connect");
        expect(flowCookie).toMatch(
          new RegExp(
            `^${Brand.OIDC_COOKIE}=[^;]+; Path=/auth/oidc/; Max-Age=${OIDC_FLOW_TTL}; HttpOnly; SameSite=Lax$`,
          ),
        );
      }),
    ),
  );

  it.live("drops an unsafe next path", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { flow } = yield* started(shared, "//evil.example");
        expect(flow?.["next"]).toBe("/dashboard");
      }),
    ),
  );

  it.live("answers 502 when the provider cannot be reached", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const broken = {
          ...fakeClient(),
          authorizationUrl: () =>
            Effect.fail(new Oidc.OidcError({ kind: "discovery", message: "down" })),
        } as Oidc.OidcClientApi;
        const reply = yield* run({ ...shared, oidc: broken }, { target: "/auth/oidc/start" });
        expect(reply.status).toBe(502);
        expect(bodyText(reply)).toContain("Sign-in is unavailable");
        expect(cookies(reply)).toEqual([]);
      }),
    ),
  );

  it.live("answers 404 with no client, with the mode off, and for other paths", () =>
    Effect.gen(function* () {
      yield* withApp(
        (shared) =>
          Effect.gen(function* () {
            expect((yield* run(shared, { target: "/auth/oidc/start" })).status).toBe(404);
          }),
        { client: undefined },
      );
      yield* withApp(
        (shared) =>
          Effect.gen(function* () {
            expect((yield* run(shared, { target: "/auth/oidc/start" })).status).toBe(404);
            expect((yield* run(shared, { target: "/auth/oidc/callback" })).status).toBe(404);
          }),
        { modes: ["api_key"] },
      );
      yield* withApp((shared) =>
        Effect.gen(function* () {
          expect((yield* run(shared, { target: "/auth/oidc/other" })).status).toBe(404);
          expect((yield* run(shared, { method: "POST", target: "/auth/oidc/start" })).status).toBe(
            404,
          );
        }),
      );
    }),
  );

  it.live("rate-limits the start route at 20 a minute", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        for (let index = 0; index < 20; index += 1) {
          expect((yield* run(shared, { target: "/auth/oidc/start" })).status).toBe(302);
        }
        const limited = yield* run(shared, { target: "/auth/oidc/start" });
        expect(limited.status).toBe(429);
        expect(header(limited, "Retry-After")).toBeDefined();
      }),
    ),
  );
});

describe("oidc callback", () => {
  it.live("denies a callback with no flow cookie", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const reply = yield* run(shared, { target: "/auth/oidc/callback?state=x&code=y" });
        expect(reply.status).toBe(403);
        expect(bodyText(reply)).toContain("Sign-in failed");
        expect(cookies(reply)).toHaveLength(2);
        expect(cookies(reply).every((value) => value.includes("Max-Age=0"))).toBe(true);
      }),
    ),
  );

  it.live("denies a state that does not match the flow", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { pair } = yield* started(shared);
        const reply = yield* run(shared, {
          target: "/auth/oidc/callback?state=wrong&code=y",
          headers: { Cookie: pair },
        });
        expect(reply.status).toBe(403);
      }),
    ),
  );

  it.live("denies a provider error and a missing code", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { pair, flow } = yield* started(shared);
        const state = String(flow?.["state"]);
        const errored = yield* run(shared, {
          target: `/auth/oidc/callback?state=${state}&error=access_denied`,
          headers: { Cookie: pair },
        });
        expect(errored.status).toBe(403);
        const missing = yield* run(shared, {
          target: `/auth/oidc/callback?state=${state}`,
          headers: { Cookie: pair },
        });
        expect(missing.status).toBe(403);
      }),
    ),
  );

  it.live("denies a failed code exchange", () =>
    withApp(
      (shared) =>
        Effect.gen(function* () {
          const { pair, flow } = yield* started(shared);
          const reply = yield* run(shared, {
            target: `/auth/oidc/callback?state=${String(flow?.["state"])}&code=abc`,
            headers: { Cookie: pair },
          });
          expect(reply.status).toBe(403);
        }),
      { client: fakeClient({ exchangeFails: true }) },
    ),
  );

  it.live("denies a user that no rule matches and audits the reason", () =>
    withApp(
      (shared) =>
        Effect.gen(function* () {
          const { pair, flow } = yield* started(shared);
          const reply = yield* run(shared, {
            target: `/auth/oidc/callback?state=${String(flow?.["state"])}&code=abc`,
            headers: { Cookie: pair },
          });
          expect(reply.status).toBe(403);
          const rows = yield* shared.store.listAudit({ limit: 5 });
          expect(rows.some((row) => row["event"] === "auth.denied")).toBe(true);
        }),
      {
        client: fakeClient({
          claims: { sub: "stranger", email: "eve@example.com", email_verified: true },
        }),
      },
    ),
  );

  it.live("starts a session for a matching user and clears the flow cookies", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { pair, flow } = yield* started(shared);
        const reply = yield* run(shared, {
          target: `/auth/oidc/callback?state=${String(flow?.["state"])}&code=abc`,
          headers: { Cookie: pair },
        });
        expect(reply.status).toBe(303);
        expect(header(reply, "Location")).toBe(`${BASE}/connect`);
        const set = cookies(reply);
        // The session, the retired session name, and the two flow cookies.
        expect(set).toHaveLength(4);
        expect(set[0]).toMatch(
          new RegExp(
            `^${Brand.SESSION_COOKIE}=[^;]+; HttpOnly; Max-Age=\\d+; Path=/; SameSite=Lax$`,
          ),
        );
        expect(set.slice(1).every((value) => value.includes("Max-Age=0"))).toBe(true);
        const session = readSigned(
          (set[0] ?? "").split(";")[0]?.slice(Brand.SESSION_COOKIE.length + 1) ?? "",
          SECRET,
        );
        expect(session?.["apiKeyId"]).toBe("oidc");
        expect(session?.["accountId"]).toBe(Oidc.oidcAccountId(ISSUER, "user-1"));
        const principal = yield* shared.store.principal(ISSUER, "user-1");
        expect(principal?.["email"]).toBe("ada@example.com");
        expect(principal?.["groups"]).toEqual(["team"]);
      }),
    ),
  );

  it.live("keeps the account a principal is already linked to, with its drafts and API key", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        // The account belongs to the old identity provider: its id is not a hash of this issuer.
        const oldAccount = "old-idp-account";
        yield* shared.store.ensureAccount(oldAccount, "Ada");
        const key = yield* shared.store.createKey(oldAccount, "laptop");
        const draft = yield* shared.store.upsert({
          html: "<!doctype html><title>Plan</title><p>kept</p>",
          filename: "plan.html",
          baseUrl: BASE,
          accountId: oldAccount,
        });
        yield* shared.store.linkPrincipal({
          issuer: ISSUER,
          subject: "user-1",
          accountId: oldAccount,
        });
        for (const attempt of [1, 2]) {
          const { pair, flow } = yield* started(shared);
          const reply = yield* run(shared, {
            target: `/auth/oidc/callback?state=${String(flow?.["state"])}&code=abc${attempt}`,
            headers: { Cookie: pair },
          });
          expect(reply.status).toBe(303);
          const session = readSigned(
            (cookies(reply)[0] ?? "").split(";")[0]?.slice(Brand.SESSION_COOKIE.length + 1) ?? "",
            SECRET,
          );
          expect(session?.["accountId"]).toBe(oldAccount);
        }
        const principal = yield* shared.store.principal(ISSUER, "user-1");
        expect(principal?.["accountId"]).toBe(oldAccount);
        expect(principal?.["email"]).toBe("ada@example.com");
        expect((yield* shared.store.listDrafts(oldAccount, BASE)).map((d) => d["draftId"])).toEqual(
          [draft["draftId"]],
        );
        expect(
          (yield* shared.store.authenticate(String(key["token"]), "other"))?.["accountId"],
        ).toBe(oldAccount);
        // No second account was minted from the hash.
        expect(yield* shared.store.account(Oidc.oidcAccountId(ISSUER, "user-1"))).toBeUndefined();
      }),
    ),
  );

  it.live("reads the groups from the userinfo answer when the token has none", () =>
    withApp(
      (shared) =>
        Effect.gen(function* () {
          const { pair, flow } = yield* started(shared);
          const reply = yield* run(shared, {
            target: `/auth/oidc/callback?state=${String(flow?.["state"])}&code=abc`,
            headers: { Cookie: pair },
          });
          expect(reply.status).toBe(303);
          const principal = yield* shared.store.principal(ISSUER, "user-2");
          expect(principal?.["groups"]).toEqual(["ops"]);
        }),
      {
        client: fakeClient({
          claims: { sub: "user-2", email: "ada@example.com", email_verified: true },
          info: { groups: ["ops"] },
        }),
      },
    ),
  );

  it.live("links a verified admin email to the local account", () =>
    withApp(
      (shared) =>
        Effect.gen(function* () {
          const { pair, flow } = yield* started(shared);
          const reply = yield* run(shared, {
            target: `/auth/oidc/callback?state=${String(flow?.["state"])}&code=abc`,
            headers: { Cookie: pair },
          });
          expect(reply.status).toBe(303);
          const session = readSigned(
            (cookies(reply)[0] ?? "").split(";")[0]?.slice(Brand.SESSION_COOKIE.length + 1) ?? "",
            SECRET,
          );
          expect(session?.["accountId"]).toBe("local");
          const principal = yield* shared.store.principal(ISSUER, "owner-1");
          expect(principal?.["instanceRole"]).toBe("admin");
        }),
      {
        linkEmails: ["boss@example.com"],
        client: fakeClient({
          claims: { sub: "owner-1", email: "boss@example.com", email_verified: true },
        }),
      },
    ),
  );

  it.live("revokes local account access when linkEmails no longer authorizes the principal", () =>
    withApp(
      (shared) =>
        Effect.gen(function* () {
          yield* shared.store.upsertPrincipal({
            issuer: ISSUER,
            subject: "owner-1",
            accountId: "local",
            relinkAccount: true,
            email: "ada@example.com",
            emailVerified: true,
            displayName: "Former Owner",
            groups: ["ops"],
            instanceRole: "admin",
            workspaces: { owner: "admin" },
          });
          const { pair, flow } = yield* started(shared);
          const reply = yield* run(shared, {
            target: `/auth/oidc/callback?state=${String(flow?.["state"])}&code=abc`,
            headers: { Cookie: pair },
          });
          expect(reply.status).toBe(303);
          const expected = Oidc.oidcAccountId(ISSUER, "owner-1");
          const session = readSigned(
            (cookies(reply)[0] ?? "").split(";")[0]?.slice(Brand.SESSION_COOKIE.length + 1) ?? "",
            SECRET,
          );
          expect(session?.["accountId"]).toBe(expected);
          const principal = yield* shared.store.principal(ISSUER, "owner-1");
          expect(principal?.["accountId"]).toBe(expected);
        }),
      {
        client: fakeClient({
          claims: {
            sub: "owner-1",
            email: "ada@example.com",
            email_verified: true,
            groups: ["ops"],
          },
        }),
      },
    ),
  );
});

describe("oidc back-channel logout", () => {
  it.live("answers 400 for a token that fails and never sets a cookie", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const reply = yield* run(shared, {
          method: "POST",
          target: "/auth/oidc/backchannel-logout",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "logout_token=bad",
        });
        expect(reply.status).toBe(400);
        expect(parseBody(reply)).toEqual({ error: "invalid_request" });
      }),
    ),
  );

  it.live("revokes the sessions of the named subject and works with the mode off", () =>
    withApp(
      (shared) =>
        Effect.gen(function* () {
          const reply = yield* run(shared, {
            method: "POST",
            target: "/auth/oidc/backchannel-logout",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: "logout_token=good",
          });
          expect(reply.status).toBe(200);
          expect(parseBody(reply)).toEqual({ ok: true });
          const rows = yield* shared.store.listAudit({ limit: 5 });
          expect(rows.some((row) => row["event"] === "auth.logout")).toBe(true);
        }),
      { modes: ["api_key"], client: fakeClient({ logoutClaims: { sub: "user-1", sid: "s1" } }) },
    ),
  );

  it.live("signs a flow cookie only with the flow key", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const ctx = makeCtx(shared, { target: "/" });
        const forged = signedValue(
          { state: "s", nonce: "n", verifier: "v", next: "/dashboard", expires: 4_000_000_000 },
          SECRET,
        );
        const reply = yield* run(shared, {
          target: "/auth/oidc/callback?state=s&code=abc",
          headers: { Cookie: `${Brand.OIDC_COOKIE}=${forged}` },
        });
        expect(reply.status).toBe(403);
        expect(purposeKey(ctx, "oidc-flow")).not.toBe(SECRET);
      }),
    ),
  );
});
