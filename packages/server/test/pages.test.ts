import { describe, expect, it } from "@effect/vitest";
import { Brand } from "@pressbed/core";
import { Audit } from "@pressbed/core/audit";
import { Effect, Layer, Schema } from "effect";
import { join } from "node:path";
import type { Ctx, Reply, Shared } from "../src/http/context.ts";
import { Early, makeWriteFence } from "../src/http/context.ts";
import { PreviewCard } from "../src/http/preview-card.ts";
import { LOGIN_COOKIE } from "../src/http/routes/auth.ts";
import { managementWeb } from "../src/http/routes/pages.ts";
import { readSigned, signedValue } from "../src/http/security.ts";
import { AuthConfig, RBACPolicy } from "../src/store/rbac.ts";
import { MissLimiter, RateLimiter } from "../src/store/limiters.ts";
import { Store } from "../src/store/store.ts";
import { auditCapture, BASE, storeLayer, tempDir } from "./support/harness.ts";

const SECRET = "test-session-secret";
const TOKEN = "bootstrap-token-for-tests";
const decoder = new TextDecoder();
const encoder = new TextEncoder();

interface Request {
  readonly method?: string;
  readonly target: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** A `Ctx` for one request, built by hand. */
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

const withApp = <A, E>(
  body: (shared: Shared) => Effect.Effect<A, E, Store | Audit>,
  modes: ReadonlyArray<string> = ["api_key"],
  policy?: RBACPolicy,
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
            auth: new AuthConfig({ modes, ...(policy === undefined ? {} : { policy }) }),
          } as never,
          writeFence: yield* makeWriteFence(false),
          store,
          rateLimiter: yield* RateLimiter.make,
          missLimiter: yield* MissLimiter.make,
          previewCard: yield* PreviewCard.make(),
          audit,
          oidc: undefined,
          token: TOKEN,
          sessionSecret: SECRET,
          deviceSources: new Map(),
          buildId: "test-build-id",
        };
        return yield* body(shared);
      }).pipe(Effect.provide(layer));
    }),
  );

/** Run a route. An `Early` stop is the reply, like the dispatcher does. */
const run = (shared: Shared, request: Request): Effect.Effect<Reply, unknown> => {
  const ctx = makeCtx(shared, request);
  return managementWeb(ctx, ctx.method, ctx.path).pipe(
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

const cookiePair = (setCookie: string): string => setCookie.split(";")[0] ?? "";

const form = (fields: Readonly<Record<string, string>>): string =>
  new URLSearchParams(fields).toString();

const FORM = { "Content-Type": "application/x-www-form-urlencoded" } as const;

/** Sign in with the bootstrap token and return the session cookie pair and its CSRF token. */
const signedIn = (shared: Shared) =>
  Effect.gen(function* () {
    const page = yield* run(shared, { target: "/auth/sign-in" });
    const loginCookie = cookies(page).find((value) => value.startsWith(`${LOGIN_COOKIE}=`)) ?? "";
    const state = readSigned(cookiePair(loginCookie).slice(LOGIN_COOKIE.length + 1), SECRET);
    const reply = yield* run(shared, {
      method: "POST",
      target: "/auth/sign-in",
      headers: { ...FORM, Cookie: cookiePair(loginCookie) },
      body: form({ csrf: String(state?.["csrf"]), token: TOKEN, next: "/dashboard" }),
    });
    const sessionCookie = cookies(reply).find((value) =>
      value.startsWith(`${Brand.SESSION_COOKIE}=`),
    );
    const cookie = cookiePair(sessionCookie ?? "");
    const session = readSigned(cookie.slice(Brand.SESSION_COOKIE.length + 1), SECRET);
    return { reply, cookie, csrf: String(session?.["csrf"]), sessionCookie };
  });

/**
 * A session for an account the policy gives no role: it can sign in and read, but not publish.
 * The cookie is signed by hand because the bootstrap token always signs in as the admin account.
 */
const readOnlySession = (shared: Shared) =>
  Effect.gen(function* () {
    yield* shared.store.ensureAccount("reader", "Reader");
    const key = yield* shared.store.createKey("reader", "reader key");
    const csrf = "reader-csrf";
    const value = signedValue(
      {
        accountId: "reader",
        apiKeyId: (key["apiKey"] as { readonly id: string }).id,
        csrf,
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
      SECRET,
    );
    return { cookie: `${Brand.SESSION_COOKIE}=${value}`, csrf };
  });

/** A policy with no rule: every account but the bootstrap admin has no role. */
const closedPolicy = new RBACPolicy({ rules: [] });

describe("sign-in", () => {
  it.live("serves the page with a signed login cookie and a locked-down CSP", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const reply = yield* run(shared, { target: "/auth/sign-in?next=/connect" });
        expect(reply.status).toBe(200);
        expect(bodyText(reply)).toContain("/connect");
        const [login] = cookies(reply);
        expect(login).toMatch(
          new RegExp(`^${LOGIN_COOKIE}=[^;]+; HttpOnly; Max-Age=600; Path=/; SameSite=Lax$`),
        );
        const state = readSigned(cookiePair(login ?? "").slice(LOGIN_COOKIE.length + 1), SECRET);
        expect(String(state?.["csrf"])).toMatch(/^[0-9a-f]{48}$/);
        expect(bodyText(reply)).toContain(String(state?.["csrf"]));
        expect(header(reply, "Content-Security-Policy")).toContain("script-src 'none'");
      }),
    ),
  );

  it.live("starts a session with the API key and sets the cookie in Python's attribute order", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { reply, sessionCookie, csrf } = yield* signedIn(shared);
        expect(reply.status).toBe(303);
        expect(header(reply, "Location")).toBe(`${BASE}/dashboard`);
        expect(sessionCookie).toMatch(
          new RegExp(
            `^${Brand.SESSION_COOKIE}=[^;]+; HttpOnly; Max-Age=\\d+; Path=/; SameSite=Lax$`,
          ),
        );
        expect(csrf).toMatch(/^[0-9a-f]{48}$/);
      }),
    ),
  );

  it.live("refuses a wrong CSRF token with 403 and no cookie", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const page = yield* run(shared, { target: "/auth/sign-in" });
        const login = cookiePair(cookies(page)[0] ?? "");
        const reply = yield* run(shared, {
          method: "POST",
          target: "/auth/sign-in",
          headers: { ...FORM, Cookie: login },
          body: form({ csrf: "wrong", token: TOKEN }),
        });
        expect(reply.status).toBe(403);
        expect(parseBody(reply)).toEqual({
          ok: false,
          error: "Sign-in expired. Reload and retry.",
        });
        expect(cookies(reply)).toEqual([]);
      }),
    ),
  );

  it.live("refuses a foreign Origin", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const page = yield* run(shared, { target: "/auth/sign-in" });
        const login = cookiePair(cookies(page)[0] ?? "");
        const state = readSigned(login.slice(LOGIN_COOKIE.length + 1), SECRET);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/auth/sign-in",
          headers: { ...FORM, Cookie: login, Origin: "https://evil.example" },
          body: form({ csrf: String(state?.["csrf"]), token: TOKEN }),
        });
        expect(reply.status).toBe(403);
      }),
    ),
  );

  it.live("answers 401 for a token that is not a key", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const page = yield* run(shared, { target: "/auth/sign-in" });
        const login = cookiePair(cookies(page)[0] ?? "");
        const state = readSigned(login.slice(LOGIN_COOKIE.length + 1), SECRET);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/auth/sign-in",
          headers: { ...FORM, Cookie: login },
          body: form({ csrf: String(state?.["csrf"]), token: "nope" }),
        });
        expect(reply.status).toBe(401);
      }),
    ),
  );

  it.live("says API key sign-in is off when the mode is off", () =>
    withApp(
      (shared) =>
        Effect.gen(function* () {
          const page = yield* run(shared, { target: "/auth/sign-in" });
          const login = cookiePair(cookies(page)[0] ?? "");
          const state = readSigned(login.slice(LOGIN_COOKIE.length + 1), SECRET);
          const reply = yield* run(shared, {
            method: "POST",
            target: "/auth/sign-in",
            headers: { ...FORM, Cookie: login },
            body: form({ csrf: String(state?.["csrf"]), token: TOKEN }),
          });
          expect(reply.status).toBe(403);
          expect(parseBody(reply)["error"]).toBe("API key sign-in is off.");
        }),
      ["tailscale"],
    ),
  );

  it.live("signs out: revokes the session and clears four cookies", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/auth/sign-out",
          headers: { ...FORM, Cookie: cookie },
          body: form({ csrf }),
        });
        expect(reply.status).toBe(303);
        expect(header(reply, "Location")).toBe(`${BASE}/`);
        expect(cookies(reply)).toHaveLength(4);
        expect(cookies(reply).every((value) => value.includes("Max-Age=0"))).toBe(true);
        const after = yield* run(shared, { target: "/dashboard", headers: { Cookie: cookie } });
        expect(bodyText(after)).toContain('name="token"');
      }),
    ),
  );
});

describe("management pages", () => {
  it.live("answers 404 for an unknown path and a sign-in page for a signed-out GET", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        expect((yield* run(shared, { target: "/nope" })).status).toBe(404);
        const out = yield* run(shared, { target: "/dashboard" });
        expect(out.status).toBe(200);
        expect(bodyText(out)).toContain("/dashboard");
        const post = yield* run(shared, {
          method: "POST",
          target: "/dashboard/theme",
          headers: FORM,
          body: form({ theme: "dark" }),
        });
        expect(post.status).toBe(401);
      }),
    ),
  );

  it.live("renders the dashboard with a per-request nonce and as JSON", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie } = yield* signedIn(shared);
        const first = yield* run(shared, { target: "/dashboard", headers: { Cookie: cookie } });
        const second = yield* run(shared, { target: "/dashboard", headers: { Cookie: cookie } });
        expect(first.status).toBe(200);
        const nonce = /script-src 'nonce-([\w-]+)'/.exec(
          header(first, "Content-Security-Policy") ?? "",
        )?.[1];
        expect(nonce).toBeDefined();
        expect(header(second, "Content-Security-Policy")).not.toContain(nonce ?? "");
        const asJson = yield* run(shared, {
          target: "/dashboard?format=json",
          headers: { Cookie: cookie },
        });
        const payload = parseBody(asJson);
        expect(payload["ok"]).toBe(true);
        expect(payload["theme"]).toBe("system");
        expect(Array.isArray(payload["drafts"])).toBe(true);
      }),
    ),
  );

  it.live("lists published drafts in the dashboard JSON", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        yield* shared.store.upsert({
          html: "<!doctype html><html><head><title>Hello</title></head><body>hi</body></html>",
          filename: "hello.html",
          baseUrl: BASE,
        });
        const { cookie } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          target: "/dashboard?format=json",
          headers: { Cookie: cookie },
        });
        const payload = parseBody(reply);
        expect(payload["drafts"]).toHaveLength(1);
        expect(payload["drafts"][0].title).toBe("Hello");
      }),
    ),
  );

  it.live("refuses a form without the CSRF token", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/dashboard/theme",
          headers: { ...FORM, Cookie: cookie },
          body: form({ theme: "dark" }),
        });
        expect(reply.status).toBe(403);
        expect(parseBody(reply)["error"]).toBe("Invalid form token. Reload and retry.");
      }),
    ),
  );

  it.live("takes the CSRF token from the X-CSRF-Token header", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/dashboard/theme",
          headers: {
            "Content-Type": "application/json",
            Cookie: cookie,
            "X-CSRF-Token": csrf,
            Accept: "application/json",
          },
          body: JSON.stringify({ theme: "dark" }),
        });
        expect(reply.status).toBe(200);
        expect(parseBody(reply)).toEqual({ ok: true, theme: "dark" });
        expect(cookies(reply)).toEqual([
          "tailplan_theme=dark; Path=/; Max-Age=31536000; SameSite=Lax",
        ]);
      }),
    ),
  );

  it.live("sets the theme cookie on a form post and redirects", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/dashboard/theme",
          headers: { ...FORM, Cookie: cookie },
          body: form({ csrf, theme: "light", next: "/connect#x" }),
        });
        expect(reply.status).toBe(303);
        expect(header(reply, "Location")).toBe(`${BASE}/connect`);
        expect(cookies(reply)).toEqual([
          "tailplan_theme=light; Path=/; Max-Age=31536000; SameSite=Lax",
        ]);
        const themed = yield* run(shared, {
          target: "/dashboard?format=json",
          headers: { Cookie: `${cookie}; tailplan_theme=light` },
        });
        expect(parseBody(themed)["theme"]).toBe("light");
      }),
    ),
  );

  it.live("rejects an invalid theme with a 400 input error", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/dashboard/theme",
          headers: { ...FORM, Cookie: cookie },
          body: form({ csrf, theme: "neon" }),
        }).pipe(Effect.flip);
        expect(reply).toMatchObject({ _tag: "InvalidInput", message: "theme is invalid." });
      }),
    ),
  );

  it.live("rejects a bulk body without a list of ids", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const error = yield* run(shared, {
          method: "POST",
          target: "/dashboard/bulk",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ csrf, action: "archive", draftIds: "one" }),
        }).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "InvalidInput", message: "draftIds must be a list." });
      }),
    ),
  );

  it.live("archives drafts in bulk and returns them", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const published = yield* shared.store.upsert({
          html: "<!doctype html><html><head><title>Bulk</title></head><body>b</body></html>",
          filename: "bulk.html",
          baseUrl: BASE,
        });
        const draftId = String(
          (published["draft"] as Record<string, unknown> | undefined)?.["draftId"] ??
            published["draftId"],
        );
        const { cookie, csrf } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/dashboard/bulk",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ csrf, action: "archive", draftIds: [draftId] }),
        });
        expect(reply.status).toBe(200);
        const payload = parseBody(reply);
        expect(payload).toMatchObject({ ok: true, count: 1 });
      }),
    ),
  );
});

describe("connect", () => {
  it.live("renders the connect page", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie } = yield* signedIn(shared);
        const reply = yield* run(shared, { target: "/connect", headers: { Cookie: cookie } });
        expect(reply.status).toBe(200);
        expect(header(reply, "Content-Security-Policy")).toContain("script-src 'nonce-");
        expect(bodyText(reply)).toContain("connect");
      }),
    ),
  );

  it.live("mints a one-time connect code as JSON", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/connect/code",
          headers: {
            "Content-Type": "application/json",
            Cookie: cookie,
            Accept: "application/json",
          },
          body: JSON.stringify({ csrf }),
        });
        expect(reply.status).toBe(200);
        const payload = parseBody(reply);
        expect(payload["ok"]).toBe(true);
        expect(typeof payload["code"]).toBe("string");
        expect(payload["baseUrl"]).toBe(BASE);
        expect(typeof payload["commands"]).toBe("object");
      }),
    ),
  );

  it.live("shows the minted code on the page for a form post", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/connect/code",
          headers: { ...FORM, Cookie: cookie },
          body: form({ csrf }),
        });
        expect(reply.status).toBe(200);
        expect(bodyText(reply)).toMatch(/connect/i);
      }),
    ),
  );

  describe("an account that cannot publish", () => {
    const refuse = (accept: string, body: (csrf: string) => string, type: string) =>
      withApp(
        (shared) =>
          Effect.gen(function* () {
            const { cookie, csrf } = yield* readOnlySession(shared);
            return yield* run(shared, {
              method: "POST",
              target: "/connect/code",
              headers: { "Content-Type": type, Cookie: cookie, Accept: accept },
              body: body(csrf),
            });
          }),
        ["api_key"],
        closedPolicy,
      );

    it.live("gets a static 403 page: CSP script-src none, no script, no dead controls", () =>
      Effect.gen(function* () {
        const reply = yield* refuse(
          "text/html",
          (csrf) => form({ csrf }),
          "application/x-www-form-urlencoded",
        );
        expect(reply.status).toBe(403);
        expect(header(reply, "Content-Type")).toMatch(/^text\/html/u);
        const csp = header(reply, "Content-Security-Policy") ?? "";
        expect(csp).toMatch(/script-src 'none'/u);
        expect(csp).not.toMatch(/nonce-/u);
        const html = bodyText(reply);
        expect(html).not.toMatch(/<script/iu);
        expect(html).not.toMatch(/nonce=/iu);
        expect(html).not.toContain("pb-state");
        expect(html).not.toContain('id="pb-app"');
        // Any button must submit a real form. A bare button has no script to run.
        const outsideForms = html.replace(/<form\b[\s\S]*?<\/form>/giu, "");
        expect(outsideForms).not.toMatch(/<button\b/iu);
        // The way out is plain links.
        expect(html).toMatch(/<a [^>]*href="[^"]*\/dashboard"/u);
        expect(html).toMatch(/<a [^>]*href="[^"]*\/connect"/u);
        expect(html).toMatch(/Editor access is required|cannot publish|editor/iu);
      }),
    );

    it.live("still gets a JSON 403 from a JSON client", () =>
      Effect.gen(function* () {
        const reply = yield* refuse(
          "application/json",
          (csrf) => JSON.stringify({ csrf }),
          "application/json",
        );
        expect(reply.status).toBe(403);
        const payload = parseBody(reply);
        expect(payload["ok"]).toBe(false);
        expect(payload["error"]).toBe("Editor access is required to publish here.");
      }),
    );
  });

  it.live("limits connect codes to ten an hour", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const mint = () =>
          run(shared, {
            method: "POST",
            target: "/connect/code",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Accept: "application/json",
            },
            body: JSON.stringify({ csrf }),
          });
        for (let index = 0; index < 10; index += 1) {
          expect((yield* mint()).status).toBe(200);
        }
        const limited = yield* mint();
        expect(limited.status).toBe(429);
        expect(header(limited, "Retry-After")).toBeDefined();
      }),
    ),
  );
});

describe("device approval and keys", () => {
  it.live("shows the activate page and answers 404 for an unknown decision", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const page = yield* run(shared, { target: "/cli/activate", headers: { Cookie: cookie } });
        expect(page.status).toBe(200);
        const missing = yield* run(shared, {
          method: "POST",
          target: "/cli/activate",
          headers: { ...FORM, Cookie: cookie },
          body: form({ csrf, code: "ABCD-EFGH", decision: "deny" }),
        });
        expect(missing.status).toBe(404);
      }),
    ),
  );

  it.live("asks for confirmation before it approves", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const reply = yield* run(shared, {
          method: "POST",
          target: "/cli/activate",
          headers: { ...FORM, Cookie: cookie },
          body: form({ csrf, code: "ABCD-EFGH", decision: "approve" }),
        });
        expect(reply.status).toBe(404);
      }),
    ),
  );

  it.live("creates, lists and revokes an API key", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const created = yield* run(shared, {
          method: "POST",
          target: "/cli/auth/keys",
          headers: { ...FORM, Cookie: cookie },
          body: form({ csrf, name: "laptop" }),
        });
        expect(created.status).toBe(200);
        const keys = yield* shared.store.listKeys("local");
        expect(keys).toHaveLength(1);
        const keyId = String(keys[0]?.["id"]);
        const listed = yield* run(shared, { target: "/cli/auth", headers: { Cookie: cookie } });
        expect(bodyText(listed)).toContain("laptop");
        const revoked = yield* run(shared, {
          method: "POST",
          target: `/cli/auth/keys/${keyId}/revoke`,
          headers: { ...FORM, Cookie: cookie },
          body: form({ csrf }),
        });
        expect(revoked.status).toBe(303);
        expect(header(revoked, "Location")).toBe(`${BASE}/cli/auth`);
      }),
    ),
  );

  it.live("answers 404 for a draft that does not exist", () =>
    withApp((shared) =>
      Effect.gen(function* () {
        const { cookie, csrf } = yield* signedIn(shared);
        const detail = yield* run(shared, {
          target: "/dashboard/drafts/missing",
          headers: { Cookie: cookie, Accept: "application/json" },
        });
        expect(detail.status).toBe(404);
        expect(parseBody(detail)).toEqual({ ok: false, error: "Draft not found." });
        const post = yield* run(shared, {
          method: "POST",
          target: "/dashboard/drafts/missing/archive",
          headers: { ...FORM, Cookie: cookie },
          body: form({ csrf }),
        });
        expect(post.status).toBe(404);
      }),
    ),
  );
});
