import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Option, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { Audit } from "@pressbed/core/audit";
import { dispatch } from "../src/http/app.ts";
import type { ServerConfig } from "../src/http/config.ts";
import type { Ctx, Reply, Shared } from "../src/http/context.ts";
import { makeWriteFence, readOnlyFromEnv } from "../src/http/context.ts";
import { PreviewCard } from "../src/http/preview-card.ts";
import { MissLimiter, RateLimiter } from "../src/store/limiters.ts";
import { AuthConfig } from "../src/store/rbac.ts";
import { Store } from "../src/store/store.ts";
import type { Doc } from "../src/store/util.ts";
import { auditCapture, BASE, FIXED_NOW, page, storeLayer, tempDir } from "./support/harness.ts";

const TOKEN = "boot-token-0123456789";

interface Request {
  readonly method: string;
  readonly path: string;
  readonly token?: string | null;
  readonly body?: string;
  readonly bytes?: Uint8Array;
  /** Hold the body read: signal `entered`, then wait for `release`. The write is then in flight. */
  readonly hold?: {
    readonly entered: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
}

const makeCtx = (shared: Shared, request: Request): Ctx => {
  const data = request.bytes ?? new TextEncoder().encode(request.body ?? "");
  const headers = new Map<string, string>();
  const token = request.token === undefined ? TOKEN : request.token;
  if (token !== null) {
    headers.set("authorization", `Bearer ${token}`);
  }
  if (request.body !== undefined || request.bytes !== undefined) {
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
    readBody: (length) =>
      request.hold === undefined
        ? Effect.succeed(data.slice(0, length))
        : Deferred.succeed(request.hold.entered, undefined).pipe(
            Effect.andThen(Deferred.await(request.hold.release)),
            Effect.as(data.slice(0, length)),
          ),
    sourceIp: "127.0.0.1",
    duplicateTailscaleLogin: false,
  };
};

const testConfig = (readOnly: boolean): ServerConfig => ({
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
  readOnly,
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

const DocJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const parseDoc = Schema.decodeUnknownSync(DocJson);
const decode = (reply: Reply): Doc =>
  parseDoc(new TextDecoder().decode(reply.body ?? new Uint8Array()));

/** Run `body` with a server over a fresh Node store at `dir/<name>`, starting fenced or not. */
const withServer = <A, E>(
  dir: string,
  name: string,
  readOnly: boolean,
  body: (
    send: (request: Request) => Effect.Effect<Reply>,
    shared: Shared,
    store: Store["Service"],
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const capture = auditCapture();
    const layer = Layer.mergeAll(storeLayer(join(dir, name), capture), capture.layer);
    return yield* Effect.gen(function* () {
      const store = yield* Store;
      const shared: Shared = {
        config: testConfig(readOnly),
        writeFence: yield* makeWriteFence(readOnly),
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
      return yield* body((request) => dispatch(makeCtx(shared, request)), shared, store);
    }).pipe(Effect.provide(layer));
  });

describe("READ_ONLY write fence", () => {
  it("reads PRESSBED_READ_ONLY and TAILPLAN_READ_ONLY", () => {
    assert.isTrue(readOnlyFromEnv({ PRESSBED_READ_ONLY: "1" }));
    assert.isTrue(readOnlyFromEnv({ TAILPLAN_READ_ONLY: "true" }));
    assert.isFalse(readOnlyFromEnv({ PRESSBED_READ_ONLY: "0" }));
    assert.isFalse(readOnlyFromEnv({}));
  });

  it.effect("answers 503 to every write and serves reads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withServer(dir, "data", true, (send, _shared, store) =>
          Effect.gen(function* () {
            const created = yield* store.upsert({
              html: page("Fenced", "<p>seen</p>"),
              filename: "fenced.html",
              baseUrl: BASE,
            });
            const draftId = String(created["draftId"]);
            const writes: ReadonlyArray<Request> = [
              { method: "POST", path: "/api/api-keys", body: '{"name":"k"}' },
              { method: "POST", path: "/api/uploads", body: "{}" },
              { method: "PATCH", path: `/api/drafts/${draftId}`, body: '{"title":"x"}' },
              { method: "DELETE", path: `/api/drafts/${draftId}` },
              {
                method: "POST",
                path: `/api/drafts/${draftId}/favorite`,
                body: '{"favorite":true}',
              },
              { method: "GET", path: "/auth/oidc/callback" },
            ];
            for (const request of writes) {
              const reply = yield* send(request);
              assert.strictEqual(reply.status, 503, `${request.method} ${request.path}`);
              assert.strictEqual(decode(reply)["code"], "read_only");
            }
            // Nothing changed.
            const keys = yield* store.listKeys("local");
            assert.strictEqual(keys.length, 0);
            assert.isDefined(yield* store.resolveDraft(draftId));

            // Reads still work, and the server stays ready without a write probe.
            assert.strictEqual((yield* send({ method: "GET", path: "/api/me" })).status, 200);
            assert.strictEqual((yield* send({ method: "GET", path: "/api/drafts" })).status, 200);
            assert.strictEqual((yield* send({ method: "GET", path: "/healthz" })).status, 200);
            // `/readyz` needs the built web assets; the store part must pass without a write probe.
            yield* store.checkReadable;
            const view = yield* send({ method: "GET", path: `/d/${draftId}`, token: null });
            assert.notStrictEqual(view.status, 503);
            // A dry-run check stores nothing, so it is not a write.
            const check = yield* send({ method: "POST", path: "/api/check", body: "{}" });
            assert.notStrictEqual(decode(check)["code"], "read_only");
          }),
        );
      }),
    ),
  );

  it.effect("writes nothing for an authenticated read, not even an audit row or a key stamp", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withServer(dir, "data", true, (send, _shared, store) =>
          Effect.gen(function* () {
            yield* store.ensureAccount("acct-read", "Reader");
            const key = String((yield* store.createKey("acct-read", "reader"))["token"]);
            const created = yield* store.upsert({
              html: page("Quiet", "<p>quiet</p>"),
              filename: "quiet.html",
              baseUrl: BASE,
            });
            const draftId = String(created["draftId"]);
            const snapshot = Effect.gen(function* () {
              const audits = yield* store.db.all<{ readonly n: number }>(
                "SELECT COUNT(*) AS n FROM audit_events",
              );
              const keys = yield* store.db.all<{ readonly doc: string }>(
                "SELECT doc FROM api_keys ORDER BY rowid",
              );
              return JSON.stringify({ audits, keys });
            });
            const before = yield* snapshot;
            for (const path of [
              "/api/me",
              "/api/drafts",
              `/d/${draftId}`,
              `/api/drafts/${draftId}/source`,
              "/api/admin/snapshot/export",
            ]) {
              yield* send({ method: "GET", path, token: key });
              yield* send({ method: "GET", path });
            }
            // A freeze that is already on is a no-op, and it writes no row either.
            yield* send({
              method: "POST",
              path: "/api/admin/read-only",
              body: '{"readOnly":true}',
            });
            assert.strictEqual(yield* snapshot, before);
          }),
        );
      }),
    ),
  );

  it.effect("acknowledges a freeze only after admitted writes finish, and exports them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withServer(dir, "data", false, (send, shared, store) =>
          Effect.gen(function* () {
            const entered = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            // A write that is past the fence check and stuck reading its body.
            const write = yield* Effect.forkChild(
              send({
                method: "POST",
                path: "/api/api-keys",
                body: '{"name":"drained-write"}',
                hold: { entered, release },
              }),
            );
            yield* Deferred.await(entered);

            const frozen = yield* Ref.make(false);
            const freeze = yield* Effect.forkChild(
              send({
                method: "POST",
                path: "/api/admin/read-only",
                body: '{"readOnly":true}',
              }).pipe(Effect.tap(() => Ref.set(frozen, true))),
            );
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            // New writes stop at once, but the freeze is not acknowledged while one is in flight.
            assert.isTrue(yield* shared.writeFence.isReadOnly);
            const late = yield* send({
              method: "POST",
              path: "/api/api-keys",
              body: '{"name":"late"}',
            });
            assert.strictEqual(late.status, 503);
            assert.isFalse(yield* Ref.get(frozen));

            yield* Deferred.succeed(release, undefined);
            const written = yield* Fiber.join(write);
            assert.isBelow(written.status, 300);
            const acknowledged = yield* Fiber.join(freeze);
            assert.strictEqual(acknowledged.status, 200);

            // The export taken after the acknowledgement holds the drained write, not the late one.
            const keys = yield* store.listKeys("local");
            assert.deepStrictEqual(
              keys.map((key) => key["name"]),
              ["drained-write"],
            );
            const exported = yield* send({ method: "GET", path: "/api/admin/snapshot/export" });
            assert.strictEqual(exported.status, 200);
            const text = new TextDecoder().decode(exported.body);
            assert.isTrue(text.includes("drained-write"));
            assert.isFalse(text.includes('"late"'));
          }),
        );
      }),
    ),
  );

  it.effect("counts a write that fails, so a freeze does not wait for it forever", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withServer(dir, "data", false, (send, shared) =>
          Effect.gen(function* () {
            const bad = yield* send({ method: "POST", path: "/api/api-keys", body: "not json" });
            assert.strictEqual(bad.status, 400);
            yield* shared.writeFence.set(true);
            assert.isTrue(yield* shared.writeFence.isReadOnly);
          }),
        );
      }),
    ),
  );

  it.effect("admits nested work while a freeze waits, and refuses it once the freeze returns", () =>
    Effect.gen(function* () {
      const fence = yield* makeWriteFence(false);
      const release = yield* Deferred.make<void>();
      const nested = yield* Deferred.make<boolean>();
      const outer = yield* Effect.forkChild(
        fence.admit(
          Effect.gen(function* () {
            yield* Deferred.await(release);
            // A freeze already waits for this write: a plain admit is refused, a nested one is not.
            assert.isTrue(Option.isNone(yield* fence.admit(Effect.void)));
            const admitted = yield* fence.admitNested(Effect.succeed(true));
            yield* Deferred.succeed(nested, Option.isSome(admitted));
          }),
        ),
      );
      yield* Effect.yieldNow;
      const freeze = yield* Effect.forkChild(fence.set(true));
      while (!(yield* fence.isReadOnly)) yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(yield* Deferred.await(nested));
      yield* Fiber.join(outer);
      yield* Fiber.join(freeze);
      assert.isTrue(Option.isNone(yield* fence.admitNested(Effect.void)));
    }),
  );

  it.effect("flips at run time and needs an admin", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withServer(dir, "data", false, (send, shared, store) =>
          Effect.gen(function* () {
            yield* store.ensureAccount("acct-plain", "Plain");
            const plain = String((yield* store.createKey("acct-plain", "plain"))["token"]);
            const denied = yield* send({
              method: "POST",
              path: "/api/admin/read-only",
              token: plain,
              body: '{"readOnly":true}',
            });
            assert.strictEqual(denied.status, 403);
            assert.isFalse(yield* shared.writeFence.isReadOnly);
            const anonymous = yield* send({
              method: "GET",
              path: "/api/admin/read-only",
              token: null,
            });
            assert.strictEqual(anonymous.status, 401);

            const bad = yield* send({
              method: "POST",
              path: "/api/admin/read-only",
              body: '{"readOnly":"yes"}',
            });
            assert.strictEqual(bad.status, 400);

            const on = yield* send({
              method: "POST",
              path: "/api/admin/read-only",
              body: '{"readOnly":true}',
            });
            assert.strictEqual(on.status, 200);
            assert.isTrue(yield* shared.writeFence.isReadOnly);
            const state = yield* send({ method: "GET", path: "/api/admin/read-only" });
            assert.isTrue(decode(state)["readOnly"]);
            const blocked = yield* send({
              method: "POST",
              path: "/api/api-keys",
              body: '{"name":"k"}',
            });
            assert.strictEqual(blocked.status, 503);

            // The admin can lift the fence while it is on.
            const off = yield* send({
              method: "POST",
              path: "/api/admin/read-only",
              body: '{"readOnly":false}',
            });
            assert.strictEqual(off.status, 200);
            const allowed = yield* send({
              method: "POST",
              path: "/api/api-keys",
              body: '{"name":"k"}',
            });
            assert.strictEqual(allowed.status, 201);
          }),
        );
      }),
    ),
  );
});

describe("admin snapshot routes", () => {
  it.effect("refuse a malformed snapshot with 400 and leave the target empty", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const exported = yield* withServer(dir, "source", false, (send, _shared, store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              html: page("Shape", "<p>shape</p>"),
              filename: "shape.html",
              baseUrl: BASE,
            });
            const reply = yield* send({ method: "GET", path: "/api/admin/snapshot/export" });
            return decode(reply);
          }),
        );
        const tables = exported["tables"] as ReadonlyArray<Doc>;
        const blobs = exported["blobs"] as ReadonlyArray<Doc>;
        const manifest = exported["manifest"] as Doc;
        const manifestBlobs = manifest["blobs"] as ReadonlyArray<Doc>;
        const first = blobs[0] as Doc;
        const broken: ReadonlyArray<readonly [string, Doc]> = [
          [
            "table missing",
            { ...exported, tables: tables.filter((table) => table["name"] !== "drafts") },
          ],
          ["blob key repeated", { ...exported, blobs: [first, first, ...blobs.slice(1)] }],
          [
            "manifest repeats a blob",
            { ...exported, manifest: { ...manifest, blobs: [...manifestBlobs, manifestBlobs[0]] } },
          ],
          [
            "negative manifest count for a missing table",
            {
              ...exported,
              tables: tables.filter((table) => table["name"] !== "drafts"),
              manifest: { ...manifest, tables: { ...(manifest["tables"] as Doc), drafts: -1 } },
            },
          ],
          [
            "blob key outside the draft layout",
            {
              ...exported,
              blobs: [{ ...first, key: "../escape.html" }],
              manifest: { ...manifest, blobs: [{ ...manifestBlobs[0], key: "../escape.html" }] },
            },
          ],
        ];
        yield* withServer(dir, "target", false, (send, _shared, store) =>
          Effect.gen(function* () {
            for (const [label, payload] of broken) {
              const reply = yield* send({
                method: "POST",
                path: "/api/admin/snapshot/import",
                body: JSON.stringify(payload),
              });
              assert.strictEqual(reply.status, 400, label);
            }
            const invalidUtf8 = yield* send({
              method: "POST",
              path: "/api/admin/snapshot/import",
              bytes: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]),
            });
            assert.strictEqual(invalidUtf8.status, 400);
            assert.strictEqual((yield* store.blobs.list).length, 0);
            assert.strictEqual((yield* store.allLiveDrafts).length, 0);
            // The target still takes the real snapshot.
            const good = yield* send({
              method: "POST",
              path: "/api/admin/snapshot/import",
              body: JSON.stringify(exported),
            });
            assert.strictEqual(good.status, 200);
          }),
        );
      }),
    ),
  );

  it.effect("move a fenced source into a fenced, empty target with a parity receipt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const exported = yield* withServer(dir, "source", false, (send, _shared, store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              html: page("Moved", "<p>moved over http</p>"),
              filename: "moved.html",
              baseUrl: BASE,
            });
            const unauthorised = yield* send({
              method: "GET",
              path: "/api/admin/snapshot/export",
              token: null,
            });
            assert.strictEqual(unauthorised.status, 401);
            // Freeze, then export: the snapshot records that it was frozen.
            yield* send({
              method: "POST",
              path: "/api/admin/read-only",
              body: '{"readOnly":true}',
            });
            const reply = yield* send({ method: "GET", path: "/api/admin/snapshot/export" });
            assert.strictEqual(reply.status, 200);
            return new TextDecoder().decode(reply.body);
          }),
        );
        assert.strictEqual(
          decode({ status: 200, headers: [], body: new TextEncoder().encode(exported) })["frozen"],
          true,
        );

        yield* withServer(dir, "target", true, (send, _shared, store) =>
          Effect.gen(function* () {
            const plain = yield* send({
              method: "POST",
              path: "/api/admin/snapshot/import",
              token: "nope",
              body: exported,
            });
            assert.strictEqual(plain.status, 401);
            const garbage = yield* send({
              method: "POST",
              path: "/api/admin/snapshot/import",
              body: '{"format":"other"}',
            });
            assert.strictEqual(garbage.status, 400);

            // The target is fenced: the import is still the one write that it takes.
            const imported = yield* send({
              method: "POST",
              path: "/api/admin/snapshot/import",
              body: exported,
            });
            assert.strictEqual(imported.status, 200);
            const receipt = decode(imported);
            assert.isTrue(receipt["ok"]);
            assert.strictEqual(receipt["versionStore"], "pragma");
            const drafts = yield* store.allLiveDrafts;
            assert.strictEqual(drafts.length, 1);

            // A second import is refused: the target now has data.
            const again = yield* send({
              method: "POST",
              path: "/api/admin/snapshot/import",
              body: exported,
            });
            assert.strictEqual(again.status, 409);
            assert.strictEqual(decode(again)["code"], "target_not_empty");
            // And it stays fenced for everything else.
            const blocked = yield* send({
              method: "POST",
              path: "/api/api-keys",
              body: '{"name":"k"}',
            });
            assert.strictEqual(blocked.status, 503);
          }),
        );
      }),
    ),
  );
});
