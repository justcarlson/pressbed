import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { Audit } from "@pressbed/core/audit";
import type { Ctx, Early, Reply, Shared } from "../src/http/context.ts";
import { makeWriteFence } from "../src/http/context.ts";
import type { ServerConfig } from "../src/http/config.ts";
import { PreviewCard } from "../src/http/preview-card.ts";
import {
  deviceApi,
  deviceSource,
  managementApi,
  patchDraft,
  rememberDeviceSource,
} from "../src/http/routes/api.ts";
import { AuthConfig } from "../src/store/rbac.ts";
import { MissLimiter, RateLimiter } from "../src/store/limiters.ts";
import type { StoreError } from "../src/store/errors.ts";
import { Store } from "../src/store/store.ts";
import type { Doc } from "../src/store/util.ts";
import { auditCapture, BASE, FIXED_NOW, page, storeLayer, tempDir } from "./support/harness.ts";

const TOKEN = "boot-token-0123456789";

interface Request {
  readonly method: string;
  readonly path: string;
  readonly query?: string;
  readonly token?: string | null;
  readonly body?: unknown;
  readonly ip?: string;
}

/** A hand-built request context over a real Store. */
const makeCtx = (shared: Shared, request: Request): Ctx => {
  const raw = request.body === undefined ? "" : JSON.stringify(request.body);
  const data = new TextEncoder().encode(raw);
  const headers = new Map<string, string>();
  const token = request.token === undefined ? TOKEN : request.token;
  if (token !== null) {
    headers.set("authorization", `Bearer ${token}`);
  }
  if (request.body !== undefined) {
    headers.set("content-length", String(data.length));
    headers.set("content-type", "application/json");
  }
  const query = request.query ?? "";
  const ip = request.ip ?? "127.0.0.1";
  return {
    method: request.method,
    isHead: false,
    target: query === "" ? request.path : `${request.path}?${query}`,
    path: request.path,
    query,
    routePath: request.path,
    clientAddress: ip,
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
    readBody: (length) => Effect.succeed(data.slice(0, length)),
    sourceIp: ip,
    duplicateTailscaleLogin: false,
  };
};

const DocJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const parseDoc = Schema.decodeUnknownSync(DocJson);

const decode = (reply: Reply): Doc =>
  parseDoc(new TextDecoder().decode(reply.body ?? new Uint8Array()));

/** `Tag: message` of a typed failure, or `ok` when the effect succeeds. */
const failure = <A>(effect: Effect.Effect<A, Early | StoreError>) =>
  effect.pipe(
    Effect.map(() => "ok"),
    Effect.catchTags({
      InvalidInput: (error) => Effect.succeed(`InvalidInput: ${error.message}`),
      PermissionDenied: (error) => Effect.succeed(`PermissionDenied: ${error.message}`),
      PolicyLimit: (error) => Effect.succeed(`PolicyLimit: ${error.message}`),
      NotFoundError: (error) => Effect.succeed(`NotFoundError: ${error.message}`),
    }),
  );

const testConfig = (auth: AuthConfig): ServerConfig => ({
  host: "127.0.0.1",
  port: 8080,
  proxyHost: undefined,
  proxyPort: undefined,
  dataDir: "",
  token: TOKEN,
  sessionSecret: undefined,
  baseUrl: BASE,
  autoBaseUrl: false,
  trustTailscale: false,
  tailscaleViewer: false,
  ownerLogin: "",
  allowedLogins: new Set(),
  viewer404Limit: 10,
  allowAnonymousUploads: false,
  uploadIpLimit: 10,
  uploadKeyLimit: 10,
  redirectViewBaseUrl: "",
  auth,
  oidc: undefined,
  readOnly: false,
  readTimeoutSeconds: 30,
  maxHandlers: 8,
  blobDir: "",
  maxBlobBytes: 1024 * 1024,
  storageQuotaBytes: 0,
  trashRetentionDays: 30,
  blobGcGraceSeconds: 172_800,
  previewRenderer: "classic-v1",
  siteTitle: "Pressbed",
  accentPalette: "",
});

/** Run `body` with a fresh store and shared state at the fixed test time. */
const withApi = <A, E>(
  body: (shared: Shared, store: Store["Service"]) => Effect.Effect<A, E>,
  auth: AuthConfig = new AuthConfig(),
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW);
      const dir = yield* tempDir;
      const capture = auditCapture();
      const layer = Layer.mergeAll(storeLayer(join(dir, "data"), capture), capture.layer);
      return yield* Effect.gen(function* () {
        const store = yield* Store;
        const shared: Shared = {
          config: testConfig(auth),
          writeFence: yield* makeWriteFence(false),
          store,
          rateLimiter: yield* RateLimiter.make,
          missLimiter: yield* MissLimiter.make,
          previewCard: yield* PreviewCard.make(),
          audit: yield* Audit,
          oidc: undefined,
          token: TOKEN,
          sessionSecret: "test-session-secret",
          deviceSources: new Map<string, number>(),
          buildId: "test-build-id",
        };
        return yield* body(shared, store);
      }).pipe(Effect.provide(layer));
    }),
  );

const call = (shared: Shared, request: Request) =>
  managementApi(makeCtx(shared, request), request.method, request.path);

const publish = (store: Store["Service"], title: string) =>
  store.upsert({
    html: page(title, `<p>${title}</p>`),
    filename: `${title}.html`,
    baseUrl: BASE,
    accountId: "local",
  });

/** A plain account with a key and no instance role. */
const plainKey = (store: Store["Service"]) =>
  Effect.gen(function* () {
    yield* store.ensureAccount("acct-plain", "Plain");
    const created = yield* store.createKey("acct-plain", "plain key");
    return String(created["token"]);
  });

/** An admin account with a key, so `/api/audit` is allowed. */
const adminKey = (store: Store["Service"]) =>
  Effect.gen(function* () {
    yield* store.ensureAccount("acct-admin", "Admin");
    yield* store.upsertPrincipal({
      issuer: "test",
      subject: "admin",
      accountId: "acct-admin",
      email: "admin@example.com",
      emailVerified: true,
      displayName: "Admin",
      groups: [],
      instanceRole: "admin",
      workspaces: {},
    });
    const created = yield* store.createKey("acct-admin", "admin key");
    return String(created["token"]);
  });

describe("GET /api/me", () => {
  it.effect("returns the caller in Python key order", () =>
    withApi((shared) =>
      Effect.gen(function* () {
        const reply = yield* call(shared, { method: "GET", path: "/api/me" });
        assert.strictEqual(reply.status, 200);
        const body = decode(reply);
        assert.deepStrictEqual(Object.keys(body), [
          "ok",
          "accountId",
          "accountName",
          "apiKeyId",
          "apiKeyName",
          "instanceRole",
          "workspaces",
          "defaultWorkspace",
          "email",
          "canPublish",
          "publishWorkspaces",
          "scope",
        ]);
        assert.strictEqual(body["accountId"], "local");
        assert.strictEqual(body["apiKeyId"], "bootstrap");
        assert.strictEqual(body["scope"], "tailnet");
      }),
    ),
  );

  it.effect("answers 401 without a valid key", () =>
    withApi((shared) =>
      Effect.gen(function* () {
        const none = yield* call(shared, { method: "GET", path: "/api/me", token: null });
        assert.strictEqual(none.status, 401);
        const wrong = yield* call(shared, { method: "GET", path: "/api/me", token: "nope" });
        assert.strictEqual(wrong.status, 401);
      }),
    ),
  );

  it.effect("answers 404 for an unknown route", () =>
    withApi((shared) =>
      Effect.gen(function* () {
        const reply = yield* call(shared, { method: "GET", path: "/api/nothing" });
        assert.strictEqual(reply.status, 404);
        assert.deepStrictEqual(decode(reply), { ok: false, error: "Not found." });
      }),
    ),
  );
});

describe("GET /api/audit", () => {
  it.effect("refuses a caller without an instance role", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const token = yield* plainKey(store);
        assert.strictEqual(
          yield* failure(call(shared, { method: "GET", path: "/api/audit", token })),
          "PermissionDenied: Admin or auditor role required.",
        );
      }),
    ),
  );

  it.effect("lists events for an admin, with limit and event filters", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const token = yield* adminKey(store);
        yield* call(shared, {
          method: "POST",
          path: "/api/api-keys",
          token,
          body: { name: "one" },
        });
        yield* call(shared, {
          method: "POST",
          path: "/api/api-keys",
          token,
          body: { name: "two" },
        });
        const all = decode(yield* call(shared, { method: "GET", path: "/api/audit", token }));
        assert.strictEqual(all["ok"], true);
        const events = all["events"] as Array<Doc>;
        assert.isAtLeast(events.length, 2);
        const only = decode(
          yield* call(shared, {
            method: "GET",
            path: "/api/audit",
            query: "event=key.create&limit=1",
            token,
          }),
        );
        const filtered = only["events"] as Array<Doc>;
        assert.strictEqual(filtered.length, 1);
        assert.strictEqual(filtered[0]?.["event"], "key.create");
      }),
    ),
  );

  it.effect("rejects a non-integer limit with the Python message", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const token = yield* adminKey(store);
        assert.strictEqual(
          yield* failure(
            call(shared, { method: "GET", path: "/api/audit", query: "limit=abc", token }),
          ),
          "InvalidInput: invalid literal for int() with base 10: 'abc'",
        );
      }),
    ),
  );
});

describe("/api/api-keys", () => {
  it.effect("creates, lists and revokes a key, and audits both", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const created = yield* call(shared, {
          method: "POST",
          path: "/api/api-keys",
          body: { name: "laptop" },
        });
        assert.strictEqual(created.status, 201);
        const body = decode(created);
        const key = body["apiKey"] as Doc;
        assert.strictEqual(key["name"], "laptop");
        assert.isString(body["token"]);

        const listed = decode(yield* call(shared, { method: "GET", path: "/api/api-keys" }));
        const names = (listed["apiKeys"] as Array<Doc>).map((item) => item["name"]);
        assert.include(names, "laptop");

        const revoked = yield* call(shared, {
          method: "POST",
          path: `/api/api-keys/${String(key["id"])}/revoke`,
          body: {},
        });
        assert.strictEqual(revoked.status, 200);
        assert.deepStrictEqual(decode(revoked), { ok: true });

        const events = (yield* store.listAudit({ limit: 10 })).map((row) => row["event"]);
        assert.include(events, "key.create");
        assert.include(events, "key.revoke");
      }),
    ),
  );

  it.effect("answers 429 with Retry-After after ten creations an hour", () =>
    withApi((shared) =>
      Effect.gen(function* () {
        for (let index = 0; index < 10; index += 1) {
          const ok = yield* call(shared, {
            method: "POST",
            path: "/api/api-keys",
            body: { name: `key${index}` },
          });
          assert.strictEqual(ok.status, 201);
        }
        const limited = yield* call(shared, {
          method: "POST",
          path: "/api/api-keys",
          body: { name: "late" },
        });
        assert.strictEqual(limited.status, 429);
        assert.deepStrictEqual(decode(limited), { ok: false, error: "Rate limit exceeded." });
        assert.isTrue(limited.headers.some(([name]) => name === "Retry-After"));
      }),
    ),
  );

  it.effect("refuses key creation by an expiring CLI key", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const expiring = yield* store.createKey("local", "cli", 3600);
        const reply = yield* call(shared, {
          method: "POST",
          path: "/api/api-keys",
          token: String(expiring["token"]),
          body: { name: "child" },
        });
        assert.strictEqual(reply.status, 403);
        assert.deepStrictEqual(decode(reply), {
          ok: false,
          error: "Expiring CLI keys cannot create new API keys.",
        });
      }),
    ),
  );
});

describe("/api/drafts", () => {
  it.effect("lists, filters and shows detail", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const first = yield* publish(store, "Alpha");
        yield* publish(store, "Beta");
        const listed = decode(yield* call(shared, { method: "GET", path: "/api/drafts" }));
        assert.strictEqual(listed["ok"], true);
        assert.strictEqual((listed["drafts"] as Array<Doc>).length, 2);
        assert.strictEqual(listed["total"], 2);
        assert.strictEqual(listed["hasMore"], false);

        const dashboard = decode(
          yield* call(shared, { method: "GET", path: "/api/drafts", query: "q=Alpha&view=active" }),
        );
        assert.strictEqual(dashboard["ok"], true);
        assert.isFalse(Object.hasOwn(dashboard, "favorites"));

        const id = String(first["draftId"]);
        const detail = yield* call(shared, { method: "GET", path: `/api/drafts/${id}` });
        assert.strictEqual(detail.status, 200);
        assert.strictEqual(decode(detail)["ok"], true);
        const versions = yield* call(shared, { method: "GET", path: `/api/drafts/${id}/versions` });
        assert.strictEqual(versions.status, 200);
      }),
    ),
  );

  it.effect("tells a bare list that more drafts follow its first 200", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        yield* Effect.forEach(
          Array.from({ length: 201 }, (_, index) => index),
          (index) => publish(store, `Many ${index}`),
          { concurrency: 1 },
        );
        const listed = decode(yield* call(shared, { method: "GET", path: "/api/drafts" }));
        assert.strictEqual((listed["drafts"] as Array<Doc>).length, 200);
        assert.strictEqual(listed["total"], 201);
        assert.strictEqual(listed["hasMore"], true);
        assert.strictEqual(listed["limit"], 200);
      }),
    ),
  );

  it.effect("patches tags, archived and favorite, and audits the edit", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Patch"))["draftId"]);
        const reply = yield* call(shared, {
          method: "PATCH",
          path: `/api/drafts/${id}`,
          body: { tags: ["a", "b"], archived: true, favorite: true },
        });
        assert.strictEqual(reply.status, 200);
        const draft = decode(reply)["draft"] as Doc;
        assert.deepStrictEqual(draft["tags"], ["a", "b"]);
        assert.strictEqual(draft["archived"], true);
        assert.strictEqual(draft["favorite"], true);
        const events = (yield* store.listAudit({ limit: 10 })).map((row) => row["event"]);
        assert.include(events, "draft.archive");
        assert.include(events, "draft.tag");
      }),
    ),
  );

  it.effect("rejects bad patch bodies with the Python messages", () =>
    withApi((shared) =>
      Effect.gen(function* () {
        const ctx = makeCtx(shared, { method: "PATCH", path: "/api/drafts/x" });
        const identity = { accountId: "local" };
        const message = (payload: Doc) => failure(patchDraft(ctx, identity, "alpha-1", payload));
        assert.strictEqual(
          yield* message({ archived: "yes" }),
          "InvalidInput: archived must be true or false.",
        );
        assert.strictEqual(
          yield* message({ tags: "a" }),
          "InvalidInput: tags must be a list of text.",
        );
        assert.strictEqual(
          yield* message({ addTags: [1] }),
          "InvalidInput: addTags must be a list of text.",
        );
      }),
    ),
  );

  it.effect("disables, enables, favorites and deletes", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Life"))["draftId"]);
        const path = `/api/drafts/${id}`;
        const off = yield* call(shared, {
          method: "POST",
          path: `${path}/disable`,
          body: { reason: "x" },
        });
        assert.deepStrictEqual(decode(off), { ok: true });
        const on = yield* call(shared, { method: "POST", path: `${path}/enable`, body: {} });
        assert.deepStrictEqual(decode(on), { ok: true });
        const bad = yield* call(shared, {
          method: "POST",
          path: `${path}/favorite`,
          body: { favorite: "yes" },
        });
        assert.strictEqual(bad.status, 400);
        assert.deepStrictEqual(decode(bad), {
          ok: false,
          error: "favorite must be true or false.",
        });
        const star = decode(
          yield* call(shared, {
            method: "POST",
            path: `${path}/favorite`,
            body: { favorite: true },
          }),
        );
        assert.deepStrictEqual(star, { ok: true, draftId: id, favorite: true });
        const gone = yield* call(shared, { method: "DELETE", path });
        assert.deepStrictEqual(decode(gone), { ok: true });
        assert.match(yield* failure(call(shared, { method: "GET", path })), /^NotFoundError: /);
      }),
    ),
  );
});

describe("device login", () => {
  it.effect("starts, polls pending, then returns the key once approved", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const started = yield* call(shared, {
          method: "POST",
          path: "/api/auth/cli/start",
          token: null,
          body: { clientName: "tester" },
          ip: "10.0.0.7",
        });
        assert.strictEqual(started.status, 200);
        const body = decode(started);
        assert.strictEqual(body["ok"], true);
        assert.strictEqual(body["verificationUri"], `${BASE}/cli/activate`);
        assert.strictEqual(
          body["verificationUriComplete"],
          `${BASE}/cli/activate?code=${String(body["userCode"])}`,
        );
        assert.strictEqual(body["interval"], 5);

        const ctx = makeCtx(shared, { method: "GET", path: "/" });
        assert.strictEqual(yield* deviceSource(ctx, String(body["userCode"])), "10.0.0.7");
        assert.strictEqual(yield* deviceSource(ctx, "NOPE-NOPE"), undefined);

        const poll = {
          method: "POST",
          path: "/api/auth/cli/poll",
          token: null,
          body: { deviceCode: body["deviceCode"], clientName: "tester" },
        };
        const pending = yield* call(shared, poll);
        assert.strictEqual(pending.status, 200);
        assert.deepStrictEqual(decode(pending), { ok: false, status: "pending", interval: 5 });

        yield* store.decideDeviceLogin(body["userCode"], "local", true);
        const approved = yield* call(shared, poll);
        assert.strictEqual(approved.status, 200);
        const done = decode(approved);
        assert.deepStrictEqual(Object.keys(done), ["ok", "status", "apiKey", "keyId", "expiresAt"]);
        assert.strictEqual(done["status"], "approved");
        assert.isString(done["apiKey"]);
        const events = (yield* store.listAudit({ limit: 5 })).map((row) => row["event"]);
        assert.include(events, "key.create");
      }),
    ),
  );

  it.effect("answers a denied code with 403", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const started = decode(
          yield* call(shared, {
            method: "POST",
            path: "/api/auth/cli/start",
            token: null,
            body: {},
          }),
        );
        yield* store.decideDeviceLogin(started["userCode"], "local", false);
        const reply = yield* call(shared, {
          method: "POST",
          path: "/api/auth/cli/poll",
          token: null,
          body: { deviceCode: started["deviceCode"] },
        });
        assert.strictEqual(reply.status, 403);
        assert.deepStrictEqual(decode(reply), {
          ok: false,
          status: "denied",
          error: "The device login was denied.",
        });
      }),
    ),
  );

  it.effect("answers 410 for an unknown code and blocks after fifteen misses", () =>
    withApi((shared) =>
      Effect.gen(function* () {
        const ask = () =>
          call(shared, {
            method: "POST",
            path: "/api/auth/cli/poll",
            token: null,
            body: { deviceCode: "x".repeat(32) },
          });
        for (let index = 0; index < 15; index += 1) {
          const reply = yield* ask();
          assert.strictEqual(reply.status, 410);
          assert.deepStrictEqual(decode(reply), {
            ok: false,
            status: "expired",
            error: "The device code expired.",
          });
        }
        const blocked = yield* ask();
        assert.strictEqual(blocked.status, 429);
        assert.deepStrictEqual(decode(blocked), {
          ok: false,
          error: "Too many unknown device codes. Try again later.",
        });
        assert.isTrue(blocked.headers.some(([name]) => name === "Retry-After"));
      }),
    ),
  );

  it.effect("limits starts to ten a minute per address", () =>
    withApi((shared) =>
      Effect.gen(function* () {
        const ctx = (ip: string) =>
          makeCtx(shared, {
            method: "POST",
            path: "/api/auth/cli/start",
            token: null,
            body: {},
            ip,
          });
        for (let index = 0; index < 10; index += 1) {
          assert.strictEqual(
            (yield* deviceApi(ctx("10.1.1.1"), "/api/auth/cli/start")).status,
            200,
          );
        }
        const limited = yield* deviceApi(ctx("10.1.1.1"), "/api/auth/cli/start");
        assert.strictEqual(limited.status, 429);
        const other = yield* deviceApi(ctx("10.1.1.2"), "/api/auth/cli/start");
        assert.strictEqual(other.status, 200);
      }),
    ),
  );

  it.effect("forgets a source after the code lifetime and evicts the oldest past 4096", () =>
    withApi((shared) =>
      Effect.gen(function* () {
        const ctx = makeCtx(shared, { method: "GET", path: "/", ip: "10.2.2.2" });
        yield* rememberDeviceSource(ctx, "AAAA-AAAA");
        assert.strictEqual(yield* deviceSource(ctx, "AAAA-AAAA"), "10.2.2.2");
        yield* TestClock.adjust("601 seconds");
        assert.strictEqual(yield* deviceSource(ctx, "AAAA-AAAA"), undefined);
        for (let index = 0; index < 4097; index += 1) {
          yield* rememberDeviceSource(ctx, `C${index}`);
        }
        assert.strictEqual(shared.deviceSources.size, 4096);
        assert.isFalse(shared.deviceSources.has("AAAA-AAAA"));
        assert.isFalse(shared.deviceSources.has("C0"));
        assert.isTrue(shared.deviceSources.has("C4096"));
      }),
    ),
  );
});
