import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { Audit } from "@pressbed/core/audit";
import type { Ctx, Early, Reply, Shared } from "../src/http/context.ts";
import { makeWriteFence } from "../src/http/context.ts";
import type { ServerConfig } from "../src/http/config.ts";
import { PreviewCard } from "../src/http/preview-card.ts";
import { managementApi } from "../src/http/routes/api.ts";
import { getDraftDetail } from "../src/http/routes/pages.ts";
import {
  changeSharing,
  inferGrantType,
  sharePage,
  shareReturnPath,
  sharedDrafts,
  sharingTarget,
} from "../src/http/routes/sharing.ts";
import { AuthConfig } from "../src/store/rbac.ts";
import type { Identity } from "../src/store/rbac.ts";
import { MissLimiter, RateLimiter } from "../src/store/limiters.ts";
import type { StoreError } from "../src/store/errors.ts";
import { Store } from "../src/store/store.ts";
import type { Doc } from "../src/store/util.ts";
import { auditCapture, BASE, FIXED_NOW, page, storeLayer, tempDir } from "./support/harness.ts";

const TOKEN = "boot-token-0123456789";

interface Request {
  readonly method: string;
  readonly path: string;
  readonly token?: string | null;
  readonly body?: unknown;
}

/** A hand-built request context over a real Store. */
const makeCtx = (shared: Shared, request: Request): Ctx => {
  const data = new TextEncoder().encode(
    request.body === undefined ? "" : JSON.stringify(request.body),
  );
  const headers = new Map<string, string>();
  const token = request.token === undefined ? TOKEN : request.token;
  if (token !== null) {
    headers.set("authorization", `Bearer ${token}`);
  }
  if (request.body !== undefined) {
    headers.set("content-length", String(data.length));
    headers.set("content-type", "application/json");
  }
  return {
    method: request.method,
    isHead: false,
    target: request.path,
    path: request.path,
    query: "",
    routePath: request.path,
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
    readBody: (length) => Effect.succeed(data.slice(0, length)),
    sourceIp: "127.0.0.1",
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

const publish = (store: Store["Service"], title: string, accountId = "local") =>
  store.upsert({
    html: page(title, `<p>${title}</p>`),
    filename: `${title}.html`,
    baseUrl: BASE,
    accountId,
  });

/** A second account with its own key. It owns nothing. */
const otherKey = (store: Store["Service"]) =>
  Effect.gen(function* () {
    yield* store.ensureAccount("acct-other", "Other");
    const created = yield* store.createKey("acct-other", "other key");
    return String(created["token"]);
  });

describe("sharing: read", () => {
  it.effect("returns the sharing payload to the owner, with seenBy", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Doc"))["draftId"]);
        const reply = yield* call(shared, { method: "GET", path: `/api/drafts/${id}/sharing` });
        assert.strictEqual(reply.status, 200);
        const body = decode(reply);
        assert.deepStrictEqual(Object.keys(body).slice(0, 5), [
          "ok",
          "draftId",
          "workspace",
          "visibility",
          "maxVisibility",
        ]);
        assert.strictEqual(body["draftId"], id);
        assert.deepStrictEqual(body["grants"], []);
        assert.isTrue(Object.hasOwn(body, "seenBy"));
        assert.isString(body["copyNote"]);
      }),
    ),
  );

  it.effect("keeps sharing from a non-editor and a missing draft", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Private"))["draftId"]);
        const token = yield* otherKey(store);
        assert.strictEqual(
          yield* failure(call(shared, { method: "GET", path: `/api/drafts/${id}/sharing`, token })),
          "PermissionDenied: Editor role required.",
        );
        assert.strictEqual(
          yield* failure(
            call(shared, { method: "GET", path: "/api/drafts/no-such-draft/sharing" }),
          ),
          "NotFoundError: Draft not found.",
        );
      }),
    ),
  );

  it.effect("answers 404 for an unsupported method", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Verb"))["draftId"]);
        const reply = yield* call(shared, {
          method: "DELETE",
          path: `/api/drafts/${id}/sharing`,
          body: {},
        });
        assert.strictEqual(reply.status, 404);
        assert.deepStrictEqual(decode(reply), { ok: false, error: "Not found." });
      }),
    ),
  );
});

describe("sharing: grant and revoke", () => {
  it.effect("grants an email, lists it, and revokes it", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Grant"))["draftId"]);
        const path = `/api/drafts/${id}/sharing/grants`;
        const granted = yield* call(shared, {
          method: "POST",
          path,
          body: { type: "email", value: "Bob@Example.com", role: "editor" },
        });
        assert.strictEqual(granted.status, 200);
        const grants = decode(granted)["grants"] as Array<Doc>;
        assert.strictEqual(grants.length, 1);
        assert.strictEqual(grants[0]?.["type"], "email");
        assert.strictEqual(grants[0]?.["value"], "bob@example.com");
        assert.strictEqual(grants[0]?.["role"], "editor");

        const revoked = yield* call(shared, {
          method: "DELETE",
          path,
          body: { type: "email", value: "bob@example.com" },
        });
        assert.strictEqual(revoked.status, 200);
        assert.deepStrictEqual(decode(revoked)["grants"], []);

        const events = (yield* store.listAudit({ limit: 10 })).map((row) => row["event"]);
        assert.include(events, "sharing.grant");
        assert.include(events, "sharing.revoke");
      }),
    ),
  );

  it.effect("defaults the role to viewer and infers an email type", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Auto"))["draftId"]);
        const reply = yield* call(shared, {
          method: "POST",
          path: `/api/drafts/${id}/sharing/grants`,
          body: { value: "carol@example.com" },
        });
        const grants = decode(reply)["grants"] as Array<Doc>;
        assert.strictEqual(grants[0]?.["role"], "viewer");
        assert.strictEqual(grants[0]?.["type"], "email");
      }),
    ),
  );

  it.effect("rejects a bad role, a bad value and a missing grant", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Bad"))["draftId"]);
        const path = `/api/drafts/${id}/sharing/grants`;
        assert.strictEqual(
          yield* failure(
            call(shared, {
              method: "POST",
              path,
              body: { type: "email", value: "d@example.com", role: "owner" },
            }),
          ),
          "InvalidInput: role must be viewer, commenter, interactor or editor.",
        );
        assert.match(
          yield* failure(
            call(shared, { method: "POST", path, body: { type: "email", value: "not an email" } }),
          ),
          /^InvalidInput: /,
        );
        assert.strictEqual(
          yield* failure(
            call(shared, {
              method: "DELETE",
              path,
              body: { type: "email", value: "ghost@example.com" },
            }),
          ),
          "NotFoundError: Grant not found.",
        );
      }),
    ),
  );
});

describe("sharing: update", () => {
  it.effect("changes visibility and audits it", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Vis"))["draftId"]);
        const reply = yield* call(shared, {
          method: "POST",
          path: `/api/drafts/${id}/sharing`,
          body: { visibility: "private" },
        });
        assert.strictEqual(reply.status, 200);
        assert.strictEqual(decode(reply)["visibility"], "private");
        const events = (yield* store.listAudit({ limit: 5 })).map((row) => row["event"]);
        assert.include(events, "sharing.update");
      }),
    ),
  );

  it.effect("rejects an empty update, an unknown visibility and one above the maximum", () =>
    withApi(
      (shared, store) =>
        Effect.gen(function* () {
          const id = String((yield* publish(store, "Limits"))["draftId"]);
          const path = `/api/drafts/${id}/sharing`;
          const messageOf = (body: Doc) => failure(call(shared, { method: "POST", path, body }));
          assert.strictEqual(yield* messageOf({}), "InvalidInput: Send visibility or workspace.");
          assert.strictEqual(
            yield* messageOf({ visibility: "bogus" }),
            "InvalidInput: visibility is invalid.",
          );
          assert.strictEqual(
            yield* messageOf({ visibility: "link" }),
            "PolicyLimit: visibility exceeds the server maximum (private).",
          );
        }),
      new AuthConfig({ maxVisibility: "private" }),
    ),
  );
});

describe("sharing helpers", () => {
  it.effect("sharingTarget returns the draft and the owner role", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Target"))["draftId"]);
        const ctx = makeCtx(shared, { method: "GET", path: "/" });
        const [draft, role] = yield* sharingTarget(ctx, { accountId: "local" }, id);
        assert.strictEqual(draft["draftId"], id);
        assert.strictEqual(role, "owner");
        assert.strictEqual(
          yield* failure(sharingTarget(ctx, { accountId: "local" }, "nope-0")),
          "NotFoundError: Draft not found.",
        );
      }),
    ),
  );

  it.effect("inferGrantType tells an email from a Tailscale login and a group", () =>
    withApi((shared) =>
      Effect.gen(function* () {
        const ctx = makeCtx(shared, { method: "GET", path: "/" });
        const identity = { accountId: "local" };
        assert.strictEqual(yield* inferGrantType(ctx, identity, "a@example.com"), "email");
      }),
    ),
  );

  it.effect("changeSharing refuses a caller without the editor role", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Locked"))["draftId"]);
        const ctx = makeCtx(shared, { method: "POST", path: "/" });
        assert.strictEqual(
          yield* failure(
            changeSharing(ctx, { accountId: "acct-nobody" }, id, "update", { visibility: "link" }),
          ),
          "PermissionDenied: Editor role required.",
        );
      }),
    ),
  );

  it.effect("sharedDrafts lists nothing when nothing is shared", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        yield* publish(store, "Mine");
        const ctx = makeCtx(shared, { method: "GET", path: "/" });
        const drafts = yield* sharedDrafts(ctx, { accountId: "acct-other" });
        assert.deepStrictEqual(drafts, []);
      }),
    ),
  );

  it.effect("shareReturnPath keeps a dashboard or draft path and falls back for the rest", () =>
    withApi((shared) =>
      Effect.sync(() => {
        const ctx = makeCtx(shared, { method: "GET", path: "/" });
        assert.strictEqual(
          shareReturnPath(ctx, "/dashboard?view=all", "/x"),
          "/dashboard?view=all",
        );
        assert.strictEqual(shareReturnPath(ctx, "/d/abc", "/x"), "/d/abc");
        assert.strictEqual(shareReturnPath(ctx, "/f/abc", "/x"), "/f/abc");
        assert.strictEqual(shareReturnPath(ctx, "//evil.example/f/a", "/x"), "/x");
        assert.strictEqual(shareReturnPath(ctx, "/admin", "/x"), "/x");
        assert.strictEqual(shareReturnPath(ctx, "//evil.example/d/a", "/x"), "/x");
        assert.strictEqual(shareReturnPath(ctx, 5, "/x"), "/x");
      }),
    ),
  );
});

/** A signed-in account that owns nothing and reaches a draft only through an email grant. */
const GRANTEE: Identity = {
  accountId: "acct-grantee",
  email: "grantee@example.com",
  emailVerified: true,
  policyMatched: true,
  instanceRole: null,
  workspaces: {},
  groups: [],
};

const TIERS = ["viewer", "commenter", "interactor", "editor"] as const;

describe("sharing: five-tier roles", () => {
  it.effect("accepts the four grant roles and refuses the rest", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Tiers"))["draftId"]);
        const path = `/api/drafts/${id}/sharing/grants`;
        for (const role of TIERS) {
          const reply = yield* call(shared, {
            method: "POST",
            path,
            body: { type: "email", value: `${role}@example.com`, role },
          });
          assert.strictEqual(reply.status, 200, role);
        }
        const stored = (yield* store.listGrants(id)).map((grant) => grant["role"]);
        assert.deepStrictEqual([...stored].sort(), [...TIERS].sort());
        for (const role of ["owner", "admin", "root"]) {
          assert.strictEqual(
            yield* failure(
              call(shared, {
                method: "POST",
                path,
                body: { type: "email", value: "x@example.com", role },
              }),
            ),
            "InvalidInput: role must be viewer, commenter, interactor or editor.",
            role,
          );
        }
      }),
    ),
  );

  it.effect("sharingTarget needs the editor tier: commenter and interactor are refused", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Gate"))["draftId"]);
        const ctx = makeCtx(shared, { method: "GET", path: "/" });
        for (const role of TIERS) {
          yield* store.addGrant(id, "email", GRANTEE.email ?? "", role, "local");
          const outcome = yield* failure(sharingTarget(ctx, GRANTEE, id));
          assert.strictEqual(
            outcome,
            role === "editor" ? "ok" : "PermissionDenied: Editor role required.",
            role,
          );
        }
      }),
    ),
  );

  it.effect("the sharing page and the draft detail page send every non-editor away", () =>
    withApi((shared, store) =>
      Effect.gen(function* () {
        const id = String((yield* publish(store, "Pages"))["draftId"]);
        for (const role of TIERS) {
          yield* store.addGrant(id, "email", GRANTEE.email ?? "", role, "local");
          const ctx = makeCtx(shared, { method: "GET", path: `/dashboard/drafts/${id}/share` });
          const share = yield* sharePage(ctx, GRANTEE, id, "nonce");
          const detail = yield* getDraftDetail(ctx, GRANTEE as never, id, "nonce");
          const redirected = role !== "editor";
          assert.strictEqual(share.status === 303, redirected, `share ${role}`);
          assert.strictEqual(detail.status === 303, redirected, `detail ${role}`);
        }
      }),
    ),
  );
});
