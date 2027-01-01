/**
 * Internet links through the server: the service over a fake Cloudflare Pages, the routes of the
 * API and the dashboard, RBAC, the pre-scan, the audit rows and the draft lifecycle.
 */
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Option, Predicate, Schema } from "effect";
import { HttpClient } from "effect/http";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Audit } from "@pressbed/core/audit";
import { generateEd25519KeyPair } from "@pressbed/public-share/crypto";
import { incrementMonthlyDeploys, readCounters, readLedger } from "@pressbed/public-share/ledger";
import { DEFAULT_RULES } from "@pressbed/public-share/scanner";
import { FakePages } from "../../public-share/test/fake-pages.ts";
import type { Ctx, Reply, Shared, WriteFence } from "../src/http/context.ts";
import { makeWriteFence } from "../src/http/context.ts";
import type { ServerConfig } from "../src/http/config.ts";
import { PreviewCard } from "../src/http/preview-card.ts";
import { makePublicShare } from "../src/http/public-share.ts";
import { loadPublicShareSettings } from "../src/http/public-share-config.ts";
import type { PublicShareSettings } from "../src/http/public-share-config.ts";
import { NodeFileSystem } from "@effect/platform-node";
import { MONTHLY_DEPLOY_BUDGET, canExternalShare } from "../src/http/public-share-contract.ts";
import type { CreateOutcome, PublicShareShape } from "../src/http/public-share-contract.ts";
import { managementApi } from "../src/http/routes/api.ts";
import { contentLimits } from "../src/http/routes/files.ts";
import { handleUpload } from "../src/http/routes/uploads.ts";
import { mayExternalShare } from "../src/http/routes/public-shares.ts";
import { sharingPayload } from "../src/http/routes/sharing.ts";
import { DASHBOARD_DRAFT_RE, DASHBOARD_PUBLIC_SHARE_RE } from "../src/http/security.ts";
import { AuthConfig, RBACPolicy } from "../src/store/rbac.ts";
import type { Identity } from "../src/store/rbac.ts";
import { MissLimiter, RateLimiter } from "../src/store/limiters.ts";
import { Store } from "../src/store/store.ts";
import type { Doc } from "../src/store/util.ts";
import { auditCapture, BASE, page, storeLayer, tempDir } from "./support/harness.ts";

const TOKEN = "boot-token-0123456789";
// Split so that no secret scanner flags this file.
const CREDENTIAL = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");
const TOPOLOGY = "100.101.102.103";

interface Request {
  readonly method: string;
  readonly path: string;
  readonly token?: string | null;
  readonly body?: unknown;
}

const makeCtx = (shared: Shared, request: Request): Ctx => {
  const data = new TextEncoder().encode(
    request.body === undefined ? "" : JSON.stringify(request.body),
  );
  const headers = new Map<string, string>();
  const token = request.token === undefined ? TOKEN : request.token;
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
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
const parseDocOption = Schema.decodeUnknownOption(DocJson);
const decode = (reply: Reply): Doc =>
  parseDoc(new TextDecoder().decode(reply.body ?? new Uint8Array()));

const testConfig = (): ServerConfig => ({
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
  auth: new AuthConfig(),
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

interface World {
  readonly shared: Shared;
  readonly store: Store["Service"];
  readonly fake: FakePages;
  readonly stateDir: string;
  readonly audit: () => ReadonlyArray<Doc>;
}

/** A real Store and, unless `enabled` is false, a real service over a fake Cloudflare. */
const withWorld = <A, E>(body: (world: World) => Effect.Effect<A, E>, enabled = true) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const capture = auditCapture();
      const layer = Layer.mergeAll(storeLayer(join(dir, "data"), capture), capture.layer);
      const fake = new FakePages();
      const keys = yield* generateEd25519KeyPair("k1");
      const stateDir = join(dir, "public-share");
      const settings: PublicShareSettings = {
        config: {
          hosts: { s: "s.example.test", share: "share.example.test" },
          publicKeys: [{ kid: keys.kid, publicKey: keys.publicKey }],
        },
        accountId: "acct",
        project: "proj",
        token: "cf-token",
        signer: { kid: keys.kid, privateKeyPem: keys.privateKeyPem },
        rules: DEFAULT_RULES,
        stateDir,
        apiBase: "https://api.test/client/v4",
      };
      return yield* Effect.gen(function* () {
        const store = yield* Store;
        const writeFence = yield* makeWriteFence(false);
        const publicShare = enabled
          ? yield* makePublicShare(settings, writeFence, {
              pages: { pollMs: 1 },
              http: Layer.succeed(HttpClient.HttpClient, fake.client),
            })
          : undefined;
        const shared: Shared = {
          config: testConfig(),
          writeFence,
          publicShare,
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
        const audit = (): ReadonlyArray<Doc> =>
          capture.lines.flatMap((line) => Option.toArray(parseDocOption(line.line)));
        return yield* body({ shared, store, fake, stateDir, audit });
      }).pipe(Effect.provide(layer));
    }),
  );

const refused = (status: number, tag: string): Reply => ({
  status,
  headers: [],
  body: new TextEncoder().encode(JSON.stringify({ ok: false, tag })),
});

const call = (shared: Shared, request: Request) =>
  managementApi(makeCtx(shared, request), request.method, request.path).pipe(
    Effect.catchTags({
      PermissionDenied: () => Effect.succeed(refused(403, "PermissionDenied")),
      NotFoundError: () => Effect.succeed(refused(404, "NotFoundError")),
    }),
    Effect.orElseSucceed(() => refused(500, "Failure")),
  );

const publish = (store: Store["Service"], title: string, body = `<p>${title}</p>`) =>
  Effect.map(
    store.upsert({
      html: page(title, body),
      filename: `${title}.html`,
      baseUrl: BASE,
      accountId: "local",
    }),
    (row) => String(row["draftId"]),
  );

/** Poll a job until it ends. */
const settle = (shared: Shared, path: string, token?: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const reply = yield* call(shared, { method: "GET", path, ...(token ? { token } : {}) });
      const body = decode(reply);
      if (body["status"] === "succeeded" || body["status"] === "failed" || reply.status !== 200) {
        return { reply, body };
      }
      yield* Effect.sleep("5 millis");
    }
    return yield* Effect.die(`job did not end: ${path}`);
  });

const otherKey = (store: Store["Service"]) =>
  Effect.gen(function* () {
    yield* store.ensureAccount("acct-other", "Other");
    return String((yield* store.createKey("acct-other", "other key"))["token"]);
  });

const events = (audit: () => ReadonlyArray<Doc>, name: string) =>
  audit().filter((row) => row["event"] === `tailplan.${name}`);

describe("public share: RBAC", () => {
  it("allows only a non-passive instance admin or the bootstrap key, as owner or admin", () => {
    const cases: ReadonlyArray<readonly [Doc, string | null, boolean]> = [
      [{ apiKeyId: "bootstrap" }, "owner", true],
      [{ apiKeyId: "bootstrap" }, "admin", true],
      [{ apiKeyId: "api_key", instanceRole: "admin" }, "owner", true],
      [{ apiKeyId: "oidc", instanceRole: "admin" }, "admin", true],
      [{ apiKeyId: "api_key", instanceRole: "admin" }, "editor", false],
      [{ apiKeyId: "api_key", instanceRole: "admin" }, "viewer", false],
      [{ apiKeyId: "api_key", instanceRole: "admin" }, null, false],
      [{ apiKeyId: "api_key", instanceRole: "auditor" }, "owner", false],
      [{ apiKeyId: "api_key", instanceRole: null }, "owner", false],
      [{ apiKeyId: "tailscale" }, "owner", false],
      [{ apiKeyId: "tailscale_header", passive: true, instanceRole: "admin" }, "owner", false],
      [{ apiKeyId: "bootstrap", passive: true }, "owner", false],
    ];
    for (const [who, role, allowed] of cases) {
      assert.strictEqual(mayExternalShare(who, role), allowed, JSON.stringify([who, role]));
    }
    assert.isFalse(canExternalShare({ passive: true, instanceRole: "admin" }));
  });

  it("routes the dashboard paths and keeps public-shares out of the ref space", () => {
    assert.strictEqual(
      DASHBOARD_DRAFT_RE.exec("/dashboard/drafts/abc/public-shares")?.[2],
      "public-shares",
    );
    assert.isNull(DASHBOARD_DRAFT_RE.exec("/dashboard/drafts/public-shares"));
    const job = DASHBOARD_PUBLIC_SHARE_RE.exec(
      "/dashboard/drafts/abc/public-shares/jobs/AAAAAAAAAAAAAAAAAAAAAA",
    );
    assert.strictEqual(job?.[2], "AAAAAAAAAAAAAAAAAAAAAA");
    const revoke = DASHBOARD_PUBLIC_SHARE_RE.exec(
      "/dashboard/drafts/abc/public-shares/BBBBBBBBBBBBBBBBBBBBBB/revoke",
    );
    assert.strictEqual(revoke?.[3], "BBBBBBBBBBBBBBBBBBBBBB");
    assert.isNull(
      DASHBOARD_PUBLIC_SHARE_RE.exec("/dashboard/drafts/abc/public-shares/short/revoke"),
    );
  });

  it.live("refuses a non-owner and a missing draft, and answers disabled without a service", () =>
    Effect.gen(function* () {
      yield* withWorld(({ shared, store }) =>
        Effect.gen(function* () {
          const id = yield* publish(store, "Mine");
          const token = yield* otherKey(store);
          const path = `/api/drafts/${id}/public-shares`;
          const list = yield* call(shared, { method: "GET", path, token });
          // The other account can read the draft, but is no owner or admin of it.
          assert.strictEqual(list.status, 403);
          assert.strictEqual(decode(list)["code"], "forbidden");
          const create = yield* call(shared, {
            method: "POST",
            path,
            token,
            body: { mode: "e2ee" },
          });
          assert.strictEqual(create.status, 403);
          const missing = yield* call(shared, {
            method: "GET",
            path: "/api/drafts/nosuchdraft/public-shares",
          });
          assert.strictEqual(missing.status, 404);
          // A file draft cannot have an internet link.
          const bytes = new Uint8Array([1, 2, 3, 4]);
          const hash = createHash("sha256").update(bytes).digest("hex");
          yield* store.putBlob(
            contentLimits(shared.config),
            hash,
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
            "image/png",
          );
          const committed = yield* store.commitFile({
            accountId: "local",
            sha256: hash,
            filename: "private.png",
            title: "private.png",
            description: null,
            slug: null,
            mimeType: "image/png",
            tags: null,
            workspace: null,
            defaultWorkspace: null,
            visibility: "private",
            grants: null,
            expiresAt: null,
            agent: null,
            source: null,
            baseUrl: BASE,
          });
          const fileId = String(committed.draft?.["draftId"]);
          const notPage = yield* call(shared, {
            method: "POST",
            path: `/api/drafts/${fileId}/public-shares`,
            body: { mode: "e2ee" },
          });
          assert.strictEqual(notPage.status, 422);
          assert.strictEqual(decode(notPage)["code"], "not_a_page");
        }),
      );
      yield* withWorld(
        ({ shared, store }) =>
          Effect.gen(function* () {
            const id = yield* publish(store, "Off");
            const reply = yield* call(shared, {
              method: "POST",
              path: `/api/drafts/${id}/public-shares`,
              body: { mode: "e2ee" },
            });
            assert.strictEqual(reply.status, 404);
            assert.strictEqual(decode(reply)["code"], "public_share_disabled");
            const sweep = yield* call(shared, {
              method: "POST",
              path: "/api/admin/public-shares/sweep",
              body: {},
            });
            assert.strictEqual(sweep.status, 200);
            assert.deepStrictEqual(decode(sweep), {
              ok: true,
              enabled: false,
              expired: 0,
              dropped: 0,
              pending: 0,
              active: 0,
              tombstones: 0,
              expiredSweptTotal: 0,
            });
          }),
        false,
      );
    }),
  );
});

describe("public share: private upload targets", () => {
  it.live("answers a foreign draft exactly like a missing one", () =>
    withWorld(({ shared, store }) =>
      Effect.gen(function* () {
        const account = "cd".repeat(16);
        yield* store.ensureAccount(account, "Desk");
        const token = String((yield* store.createKey(account, "desk key"))["token"]);
        const binding = (subject: string, workspace: string, account_id: string) => ({
          issuer: "https://id.example.com",
          subject,
          workspace,
          account_id,
        });
        const policy = new RBACPolicy({
          personal_workspaces: {
            bindings: [binding("creator", "owner", "local"), binding("desk", "desk", account)],
          },
        });
        const personal: Shared = {
          ...shared,
          config: {
            ...shared.config,
            uploadIpLimit: 100,
            uploadKeyLimit: 100,
            auth: new AuthConfig({ policy }),
          },
          // Every draft holds an internet link.
          publicShare: {
            ...shared.publicShare!,
            listForDraft: () => Effect.succeed([{} as never]),
          },
        };
        const seed = (accountId: string, workspace: string) =>
          Effect.map(
            store.upsert({
              html: page("Seed", "<p>Seed</p>"),
              baseUrl: BASE,
              accountId,
              workspace,
              visibility: "private",
            }),
            (row) => String(row["draftId"]),
          );
        const upload = (draftId: string, extra: Doc) =>
          handleUpload(
            makeCtx(personal, {
              method: "POST",
              path: "/api/uploads",
              token,
              body: { html: page("Next", "<p>Next</p>"), draftId, ...extra },
            }),
          ).pipe(
            Effect.catchTag("Early", (early) => Effect.succeed(early.reply)),
            Effect.catchTag("NotFoundError", () => Effect.succeed(refused(404, "NotFoundError"))),
            Effect.map((reply) => [reply.status, decode(reply)] as const),
          );
        const foreign = [yield* seed("local", "owner"), yield* seed("local", "team")];
        const variants: ReadonlyArray<Doc> = [
          {},
          { workspace: "desk" },
          { visibility: "link" },
          { visibility: "workspace" },
          { grants: [{ type: "email", value: "a@example.com", role: "viewer" }] },
        ];
        for (const extra of variants) {
          const missing = yield* upload("0".repeat(foreign[0]!.length), extra);
          for (const id of foreign) {
            assert.deepStrictEqual(yield* upload(id, extra), missing, JSON.stringify(extra));
          }
        }
        // The owner of the target draft still gets the reason.
        const [status, body] = yield* upload(yield* seed(account, "team"), { workspace: "desk" });
        assert.strictEqual(status, 422);
        assert.strictEqual(body["error"], "Revoke internet links before moving this draft.");
      }),
    ),
  );
});

describe("public share: sharing payload", () => {
  it.live("adds publicSharing for the owner admin, never for a passive identity", () =>
    withWorld(({ shared, store }) =>
      Effect.gen(function* () {
        const id = yield* publish(store, "Payload");
        const draft = (yield* store.resolveDraft(id)) as Doc;
        const ctx = makeCtx(shared, { method: "GET", path: "/" });
        const owner = { accountId: "local", apiKeyId: "bootstrap", instanceRole: null } as Identity;
        const payload = yield* sharingPayload(ctx, draft, owner, "owner");
        const block = payload["publicSharing"] as Doc;
        assert.strictEqual(block["enabled"], true);
        assert.deepStrictEqual(block["hosts"], {
          s: "s.example.test",
          share: "share.example.test",
        });
        assert.strictEqual(block["latestVersion"], 1);
        assert.strictEqual(block["disabled"], false);
        assert.deepStrictEqual(block["shares"], []);
        const passive = { ...owner, passive: true } as Identity;
        assert.isFalse("publicSharing" in (yield* sharingPayload(ctx, draft, passive, "owner")));
        const editor = yield* sharingPayload(ctx, draft, owner, "editor");
        assert.isFalse("publicSharing" in editor);
      }),
    ),
  );
});

describe("public share: create, poll and revoke", () => {
  it.live("publishes an encrypted link, hands out its key once, and audits it", () =>
    withWorld(({ shared, store, stateDir, audit }) =>
      Effect.gen(function* () {
        const id = yield* publish(store, "Secret");
        const path = `/api/drafts/${id}/public-shares`;
        const started = yield* call(shared, {
          method: "POST",
          path,
          body: { mode: "e2ee", ttl: "7d", passphrase: "correct horse" },
        });
        assert.strictEqual(started.status, 202);
        const body = decode(started);
        assert.strictEqual(body["status"], "pending");
        assert.isTrue(
          started.headers.some(
            ([key, value]) => key === "Cache-Control" && value.includes("no-store"),
          ),
        );
        const jobPath = `${path}/jobs/${String(body["jobId"])}`;
        const first = yield* settle(shared, jobPath);
        assert.strictEqual(first.body["status"], "succeeded", JSON.stringify(first.body));
        const oneTime = String(first.body["oneTimeUrl"]);
        assert.match(oneTime, /^https:\/\/s\.example\.test\/s\/[A-Za-z0-9_-]{22}#k=/u);
        const share = first.body["share"] as Doc;
        assert.strictEqual(share["mode"], "e2ee");
        assert.strictEqual(share["hasPassphrase"], true);
        assert.strictEqual(share["url"], null);
        assert.strictEqual(share["draftVersion"], 1);
        assert.isFalse("has_passphrase" in share);
        // The key is gone after the first succeeded poll.
        const second = decode(yield* call(shared, { method: "GET", path: jobPath }));
        assert.isFalse("oneTimeUrl" in second);
        // It never reaches the ledger.
        const ledger = yield* readLedger(stateDir);
        assert.isFalse(JSON.stringify(ledger).includes(oneTime.split("#k=")[1] ?? "x"));
        // The list shows it, without a key.
        const listed = decode(yield* call(shared, { method: "GET", path }));
        const shares = listed["shares"] as Array<Doc>;
        assert.strictEqual(shares.length, 1);
        assert.strictEqual(shares[0]?.["status"], "active");
        const created = events(audit, "draft.public_share.create");
        assert.strictEqual(created.length, 1);
        assert.strictEqual(created[0]?.["share_mode"], "e2ee");
        assert.strictEqual(created[0]?.["share_host"], "s");
        assert.strictEqual(created[0]?.["passphrase_protected"], true);
        assert.isFalse(JSON.stringify(audit()).includes("correct horse"));

        // Revoke: 202, then a tombstone.
        const shareId = String(share["shareId"]);
        const revoked = yield* call(shared, { method: "DELETE", path: `${path}/${shareId}` });
        assert.strictEqual(revoked.status, 202);
        const done = yield* settle(shared, `${path}/jobs/${String(decode(revoked)["jobId"])}`);
        assert.strictEqual(done.body["status"], "succeeded", JSON.stringify(done.body));
        const after = (yield* readLedger(stateDir)).entries.find(
          (entry) => entry.shareId === shareId,
        );
        assert.strictEqual(after?.status, "tombstoned");
        assert.strictEqual(events(audit, "draft.public_share.revoke").length, 1);
        assert.deepStrictEqual(decode(yield* call(shared, { method: "GET", path }))["shares"], []);
      }),
    ),
  );

  it.live("publishes a public page with its URL, and lets another account see no job", () =>
    withWorld(({ shared, store }) =>
      Effect.gen(function* () {
        const id = yield* publish(store, "Open");
        const path = `/api/drafts/${id}/public-shares`;
        const started = yield* call(shared, {
          method: "POST",
          path,
          body: { mode: "public", slug: "open-doc", ttl: "none" },
        });
        assert.strictEqual(started.status, 202, JSON.stringify(decode(started)));
        const jobPath = `${path}/jobs/${String(decode(started)["jobId"])}`;
        const token = yield* otherKey(store);
        assert.strictEqual(
          (yield* call(shared, { method: "GET", path: jobPath, token })).status,
          403,
        );
        const done = yield* settle(shared, jobPath);
        const share = done.body["share"] as Doc;
        assert.strictEqual(share["url"], "https://share.example.test/p/open-doc/");
        assert.strictEqual(share["expiresAt"], null);
        assert.isFalse("oneTimeUrl" in done.body);
      }),
    ),
  );

  it.live("blocks on the pre-scan before the 202 and audits the block", () =>
    withWorld(({ shared, store, fake, audit }) =>
      Effect.gen(function* () {
        const id = yield* publish(store, "Leaky", `<p>${CREDENTIAL}</p><p>${TOPOLOGY}</p>`);
        const path = `/api/drafts/${id}/public-shares`;
        const e2ee = yield* call(shared, { method: "POST", path, body: { mode: "e2ee" } });
        assert.strictEqual(e2ee.status, 422);
        const body = decode(e2ee);
        assert.strictEqual(body["code"], "scan_blocked");
        const findings = body["findings"] as Array<Doc>;
        assert.isTrue(findings.some((item) => item["kind"] === "credential"));
        assert.isFalse(JSON.stringify(body).includes(CREDENTIAL));
        const blocked = events(audit, "draft.public_share.blocked");
        assert.strictEqual(blocked.length, 1);
        assert.strictEqual(blocked[0]?.["outcome"], "error");
        assert.strictEqual(blocked[0]?.["error_type"], "failure");
        assert.strictEqual(blocked[0]?.["reason"], "scan_blocked");
        assert.strictEqual(fake.posts, 0);

        // Topology only: blocked until each finding is acknowledged, in e2ee only.
        const topo = yield* publish(store, "Topo", `<p>${TOPOLOGY}</p>`);
        const topoPath = `/api/drafts/${topo}/public-shares`;
        const first = decode(
          yield* call(shared, { method: "POST", path: topoPath, body: { mode: "e2ee" } }),
        );
        const tokens = (first["findings"] as Array<Doc>).map((item) => String(item["token"]));
        assert.isAbove(tokens.length, 0);
        const bad = yield* call(shared, {
          method: "POST",
          path: topoPath,
          body: { mode: "e2ee", allowedFindings: [`${tokens[0]?.split(":")[0]}:zz`] },
        });
        assert.strictEqual(bad.status, 400);
        assert.strictEqual(decode(bad)["code"], "invalid_finding_token");
        const pub = yield* call(shared, {
          method: "POST",
          path: topoPath,
          body: { mode: "public" },
        });
        assert.strictEqual(pub.status, 422);
        const ok = yield* call(shared, {
          method: "POST",
          path: topoPath,
          body: { mode: "e2ee", allowedFindings: tokens },
        });
        assert.strictEqual(ok.status, 202, JSON.stringify(decode(ok)));
        const done = yield* settle(shared, `${topoPath}/jobs/${String(decode(ok)["jobId"])}`);
        assert.strictEqual(done.body["status"], "succeeded", JSON.stringify(done.body));
      }),
    ),
  );

  it.live("refuses a disabled draft, a bad request and an empty budget", () =>
    withWorld(({ shared, store, stateDir }) =>
      Effect.gen(function* () {
        const id = yield* publish(store, "Rules");
        const path = `/api/drafts/${id}/public-shares`;
        const mode = yield* call(shared, { method: "POST", path, body: { mode: "nope" } });
        assert.strictEqual(mode.status, 400);
        const ttl = yield* call(shared, {
          method: "POST",
          path,
          body: { mode: "e2ee", ttl: "3d" },
        });
        assert.strictEqual(ttl.status, 400);
        const phrase = yield* call(shared, {
          method: "POST",
          path,
          body: { mode: "public", passphrase: "x" },
        });
        assert.strictEqual(phrase.status, 400);

        for (let index = 0; index < MONTHLY_DEPLOY_BUDGET; index += 1) {
          yield* incrementMonthlyDeploys(stateDir, new Date());
        }
        const budget = yield* call(shared, { method: "POST", path, body: { mode: "e2ee" } });
        assert.strictEqual(budget.status, 429);
        assert.strictEqual(decode(budget)["code"], "deploy_budget_exceeded");

        yield* store.changeDraft("local", id, "disable", null);
        const disabled = yield* call(shared, { method: "POST", path, body: { mode: "e2ee" } });
        assert.strictEqual(disabled.status, 409);
        assert.strictEqual(decode(disabled)["code"], "draft_disabled");
      }),
    ),
  );
});

describe("public share: lifecycle", () => {
  it.live("keeps links on disable, blocks the snapshot export, and revokes them on delete", () =>
    withWorld(({ shared, store, stateDir }) =>
      Effect.gen(function* () {
        const id = yield* publish(store, "Life");
        const path = `/api/drafts/${id}/public-shares`;
        const started = decode(
          yield* call(shared, { method: "POST", path, body: { mode: "public" } }),
        );
        const done = yield* settle(shared, `${path}/jobs/${String(started["jobId"])}`);
        assert.strictEqual(done.body["status"], "succeeded", JSON.stringify(done.body));

        const exported = yield* call(shared, { method: "GET", path: "/api/admin/snapshot/export" });
        assert.strictEqual(exported.status, 409);
        assert.strictEqual(decode(exported)["code"], "active_public_shares");

        yield* call(shared, { method: "POST", path: `/api/drafts/${id}/disable`, body: {} });
        assert.strictEqual((yield* readLedger(stateDir)).entries[0]?.status, "active");
        yield* call(shared, { method: "POST", path: `/api/drafts/${id}/enable`, body: {} });

        const deleted = yield* call(shared, {
          method: "DELETE",
          path: `/api/drafts/${id}`,
          body: {},
        });
        assert.strictEqual(deleted.status, 200);
        for (let attempt = 0; attempt < 400; attempt += 1) {
          const entries = (yield* readLedger(stateDir)).entries;
          if (entries.every((entry) => entry.status === "tombstoned")) break;
          yield* Effect.sleep("5 millis");
        }
        assert.strictEqual((yield* readLedger(stateDir)).entries[0]?.status, "tombstoned");
        const again = yield* call(shared, { method: "GET", path: "/api/admin/snapshot/export" });
        assert.notStrictEqual(again.status, 409);
      }),
    ),
  );

  it.live("runs an admin sweep as a job with its metrics", () =>
    withWorld(({ shared }) =>
      Effect.gen(function* () {
        const started = yield* call(shared, {
          method: "POST",
          path: "/api/admin/public-shares/sweep",
          body: {},
        });
        assert.strictEqual(started.status, 202);
        const jobId = String(decode(started)["jobId"]);
        const done = yield* settle(shared, `/api/admin/public-shares/jobs/${jobId}`);
        assert.strictEqual(done.body["status"], "succeeded", JSON.stringify(done.body));
        for (const key of [
          "expired",
          "dropped",
          "pending",
          "active",
          "tombstones",
          "expiredSweptTotal",
        ]) {
          assert.isNumber(done.body[key], key);
        }
      }),
    ),
  );
});

/** The service alone over a fake Cloudflare, with a gate that can hold one deployment. */
const withService = <A, E>(
  body: (world: {
    readonly service: PublicShareShape;
    readonly writeFence: WriteFence;
    readonly stateDir: string;
    readonly hold: (draftTitle: string) => Effect.Effect<{
      readonly entered: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    }>;
    readonly setClock: (date: Date) => void;
  }) => Effect.Effect<A, E>,
  start = new Date(),
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const fake = new FakePages();
      const keys = yield* generateEd25519KeyPair("k1");
      const stateDir = join(dir, "public-share");
      let clock = start;
      let held:
        | { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
        | undefined;
      const client = HttpClient.make((request, url) => {
        const gate = held;
        if (
          gate !== undefined &&
          request.method === "POST" &&
          url.pathname.endsWith("/deployments")
        ) {
          held = undefined;
          return Deferred.succeed(gate.entered, undefined).pipe(
            Effect.andThen(Deferred.await(gate.release)),
            Effect.andThen(fake.client.execute(request)),
          );
        }
        return fake.client.execute(request);
      });
      const writeFence = yield* makeWriteFence(false);
      const service = yield* makePublicShare(
        {
          config: {
            hosts: { s: "s.example.test", share: "share.example.test" },
            publicKeys: [{ kid: keys.kid, publicKey: keys.publicKey }],
          },
          accountId: "acct",
          project: "proj",
          token: "cf-token",
          signer: { kid: keys.kid, privateKeyPem: keys.privateKeyPem },
          rules: DEFAULT_RULES,
          stateDir,
          apiBase: "https://api.test/client/v4",
        },
        writeFence,
        {
          now: () => clock,
          pages: { pollMs: 1 },
          http: Layer.succeed(HttpClient.HttpClient, client),
        },
      );
      const hold = () =>
        Effect.gen(function* () {
          const gate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          held = gate;
          return gate;
        });
      return yield* body({
        service,
        writeFence,
        stateDir,
        hold,
        setClock: (date) => {
          clock = date;
        },
      });
    }),
  );

const createFor = (
  service: PublicShareShape,
  draftId: string,
  mode: "public" | "e2ee" = "public",
) =>
  service.create({
    draftId,
    draftVersion: 1,
    title: draftId,
    pages: [{ path: "index.html", content: page(draftId, `<p>${draftId}</p>`) }],
    mode,
    hostKey: mode === "public" ? "share" : "s",
    ttl: "14d",
    replace: false,
    allowedFindings: [],
    accountId: "local",
    onCreated: () => Effect.void,
  });

const startedId = (outcome: CreateOutcome): string => {
  assert.isTrue(Predicate.isTagged(outcome, "Started"), JSON.stringify(outcome));
  return Predicate.isTagged(outcome, "Started") ? outcome.jobId : "";
};

const waitJob = (service: PublicShareShape, jobId: string, draftId: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const view = yield* service.job(jobId, { draftId, accountId: "local" });
      if (view !== undefined && (view.status === "succeeded" || view.status === "failed")) {
        return view;
      }
      yield* Effect.sleep("5 millis");
    }
    return yield* Effect.die(`job did not end: ${jobId}`);
  });

/** Wait until every share of `draftId` has left the active state, or fail. */
const waitNotActive = (stateDir: string, draftId: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const entries = (yield* readLedger(stateDir)).entries.filter((e) => e.draftId === draftId);
      if (entries.length > 0 && entries.every((entry) => entry.status === "tombstoned")) return;
      yield* Effect.sleep("5 millis");
    }
    return yield* Effect.die(`shares of ${draftId} stayed live`);
  });

describe("public share: draft delete, freeze and budget races", () => {
  it.live("stops a queued create when its draft is deleted after the 202 (S1a)", () =>
    withService(({ service, stateDir, hold }) =>
      Effect.gen(function* () {
        const gate = yield* hold("other");
        const first = startedId(yield* createFor(service, "draft-other"));
        yield* Deferred.await(gate.entered);
        const second = startedId(yield* createFor(service, "draft-deleted"));
        yield* service.revokeForDraft("draft-deleted");
        yield* Deferred.succeed(gate.release, undefined);

        assert.strictEqual((yield* waitJob(service, first, "draft-other")).status, "succeeded");
        const view = yield* waitJob(service, second, "draft-deleted");
        assert.strictEqual(view.status, "failed");
        assert.strictEqual(view.code, "draft_deleted");
        const entries = (yield* readLedger(stateDir)).entries;
        assert.isUndefined(entries.find((entry) => entry.draftId === "draft-deleted"));
        assert.strictEqual(yield* service.hasLiveShares, true, "draft-other is still live");
      }),
    ),
  );

  it.live("revokes a create that was mid-deploy when its draft was deleted (S1a)", () =>
    withService(({ service, stateDir, hold }) =>
      Effect.gen(function* () {
        const gate = yield* hold("racing");
        const created = startedId(yield* createFor(service, "draft-racing"));
        yield* Deferred.await(gate.entered);
        // The ledger has nothing yet: only the running create job says a share is coming.
        yield* service.revokeForDraft("draft-racing");
        yield* Deferred.succeed(gate.release, undefined);
        assert.strictEqual((yield* waitJob(service, created, "draft-racing")).status, "succeeded");
        yield* waitNotActive(stateDir, "draft-racing");
        assert.strictEqual(yield* service.hasLiveShares, false);
      }),
    ),
  );

  it.live("admits the draft revoke before the delete answers, so a freeze waits for it (S1b)", () =>
    withService(({ service, writeFence, stateDir }) =>
      Effect.gen(function* () {
        const created = startedId(yield* createFor(service, "draft-live", "e2ee"));
        assert.strictEqual((yield* waitJob(service, created, "draft-live")).status, "succeeded");

        // As the DELETE route: an admitted write, and a freeze that starts while it runs.
        const freezing = yield* Deferred.make<void>();
        const freeze = yield* writeFence.admit(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              Deferred.succeed(freezing, undefined).pipe(Effect.andThen(writeFence.set(true))),
            );
            yield* Deferred.await(freezing);
            while (!(yield* writeFence.isReadOnly)) yield* Effect.yieldNow;
            yield* service.revokeForDraft("draft-live");
            return fiber;
          }),
        );
        assert.isTrue(Option.isSome(freeze));
        if (Option.isSome(freeze)) yield* Fiber.join(freeze.value);
        // The freeze has returned: no write is left, so the share is already revoked.
        assert.strictEqual((yield* readLedger(stateDir)).entries[0]?.status, "tombstoned");
      }),
    ),
  );

  it.live("refuses a create while the server is read-only, with no job left behind", () =>
    withService(({ service, writeFence }) =>
      Effect.gen(function* () {
        yield* writeFence.set(true);
        const outcome = yield* createFor(service, "draft-frozen");
        assert.deepStrictEqual(outcome, {
          _tag: "Refused",
          status: 503,
          code: "read_only",
          error: "Pressbed is read-only. Try again later.",
        });
        assert.strictEqual(yield* service.hasLiveShares, false);
      }),
    ),
  );

  it.live("counts a create that is accepted but not yet written as live (S2a)", () =>
    withService(({ service, hold }) =>
      Effect.gen(function* () {
        const gate = yield* hold("pending");
        startedId(yield* createFor(service, "draft-pending"));
        assert.strictEqual(yield* service.hasLiveShares, true);
        yield* Deferred.await(gate.entered);
        assert.strictEqual(yield* service.hasLiveShares, true);
        yield* Deferred.succeed(gate.release, undefined);
      }),
    ),
  );

  it.live("fails closed when the ledger cannot be read (S2b)", () =>
    withService(({ service, stateDir }) =>
      Effect.gen(function* () {
        yield* Effect.sync(() => {
          mkdirSync(stateDir, { recursive: true, mode: 0o700 });
          writeFileSync(join(stateDir, "ledger.json"), "{corrupt-json", { mode: 0o600 });
        });
        assert.strictEqual(yield* service.hasLiveShares, true);
      }),
    ),
  );

  it.live("counts each deploy against the month it runs in (S3)", () =>
    withService(
      ({ service, setClock, stateDir }) =>
        Effect.gen(function* () {
          setClock(new Date("2027-01-01T00:10:00.000Z"));
          const created = startedId(yield* createFor(service, "draft-jan"));
          assert.strictEqual((yield* waitJob(service, created, "draft-jan")).status, "succeeded");
          const counters = yield* readCounters(stateDir);
          assert.strictEqual(counters.deployMonth, "2027-01");
          assert.strictEqual(counters.monthlyDeploys, 1);
        }),
      new Date("2026-12-31T23:50:00.000Z"),
    ),
  );

  it.effect("loads sandboxOrigin and aliasHosts from env and fails closed on invalid values", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const pair = yield* generateEd25519KeyPair("k1");
      const tokenFile = join(dir, "token");
      const keyFile = join(dir, "key.pem");
      writeFileSync(tokenFile, "cf-token\n", { mode: 0o600 });
      writeFileSync(keyFile, pair.privateKeyPem, { mode: 0o600 });
      const baseEnv: Record<string, string> = {
        PUBLIC_HOST_S: "share.example.test",
        PUBLIC_HOST_SHARE: "share.example.test",
        PUBLIC_CF_ACCOUNT_ID: "acct1",
        PUBLIC_CF_PROJECT: "pressbed-public",
        PUBLIC_CF_TOKEN_FILE: tokenFile,
        PUBLIC_SIGNING_KEY_FILE: keyFile,
        PUBLIC_SANDBOX_ORIGIN: "https://pressbed-sandbox.pages.dev/",
        PUBLIC_ALIAS_HOSTS: "s.example.test, alias.example.test",
      };
      const loaded = yield* loadPublicShareSettings({
        env: (suffix) => Effect.succeed(baseEnv[suffix] ?? ""),
        fail: (message) => message,
        dataDir: dir,
        expand: (path) => path,
      }).pipe(Effect.provide(NodeFileSystem.layer));
      assert.strictEqual(loaded?.config.sandboxOrigin, "https://pressbed-sandbox.pages.dev");
      assert.deepStrictEqual(loaded?.config.aliasHosts, ["s.example.test", "alias.example.test"]);

      const badEnv: Record<string, string> = {
        ...baseEnv,
        PUBLIC_SANDBOX_ORIGIN: "https://sandbox.test/extra-path",
      };
      const err = yield* Effect.flip(
        loadPublicShareSettings({
          env: (suffix) => Effect.succeed(badEnv[suffix] ?? ""),
          fail: (message) => message,
          dataDir: dir,
          expand: (path) => path,
        }).pipe(Effect.provide(NodeFileSystem.layer)),
      );
      assert.include(err, "sandbox origin");
    }),
  );
});
