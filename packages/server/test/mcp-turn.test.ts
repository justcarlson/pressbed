/**
 * `/mcp` for the cartridge tools: the write fence, the key scopes and the draft-bound turn scope.
 * The server runs in this process, so a test can hand `mcpServe` a principal that the token check
 * of a later wave will produce.
 */
/* oxlint-disable typescript/no-explicit-any -- JSON-RPC replies are read loosely in a test */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { Audit } from "@pressbed/core/audit";
import type { ServerConfig } from "../src/http/config.ts";
import type { Ctx, Reply, Shared } from "../src/http/context.ts";
import { makeWriteFence } from "../src/http/context.ts";
import { PreviewCard } from "../src/http/preview-card.ts";
import { jsonError } from "../src/http/reply.ts";
import { mcpServe } from "../src/http/routes/mcp.ts";
import type { Principal } from "../src/http/routes/mcp.ts";
import { MissLimiter, RateLimiter } from "../src/store/limiters.ts";
import { AuthConfig } from "../src/store/rbac.ts";
import { Store } from "../src/store/store.ts";
import { auditCapture, BASE, FIXED_NOW, storeLayer, tempDir } from "./support/harness.ts";

const TOKEN = "boot-token-0123456789";

const makeCtx = (shared: Shared, body: unknown): Ctx => {
  const data = new TextEncoder().encode(JSON.stringify(body));
  const headers = new Map<string, string>([
    ["authorization", `Bearer ${TOKEN}`],
    ["content-length", String(data.length)],
    ["content-type", "application/json"],
  ]);
  return {
    method: "POST",
    isHead: false,
    target: "/mcp",
    path: "/mcp",
    query: "",
    routePath: "/mcp",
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

const Body = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const parseBody = Schema.decodeUnknownSync(Body);

interface Rpc {
  readonly status: number;
  readonly body: any;
}

interface Rig {
  readonly shared: Shared;
  readonly principal: (scope: "ro" | "rw" | "turn", draftId?: string) => Effect.Effect<Principal>;
  readonly rpc: (principal: Principal, method: string, params?: unknown) => Effect.Effect<Rpc>;
  readonly call: (principal: Principal, name: string, args?: unknown) => Effect.Effect<Rpc>;
}

/** A server over a fresh store at `dir/data`, fenced or not. */
const withRig = <A, E>(dir: string, readOnly: boolean, body: (rig: Rig) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const capture = auditCapture();
    const layer = Layer.mergeAll(storeLayer(join(dir, "data"), capture), capture.layer);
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
      const noDispatch = (): Effect.Effect<Reply> => Effect.succeed(jsonError(500, "no dispatch"));
      const rpc = (principal: Principal, method: string, params?: unknown) =>
        mcpServe(
          makeCtx(shared, { jsonrpc: "2.0", id: 1, method, params }),
          noDispatch,
          principal,
        ).pipe(
          Effect.map((reply): Rpc => ({
            status: reply.status,
            body: parseBody(new TextDecoder().decode(reply.body ?? new Uint8Array())),
          })),
          Effect.orDie,
        );
      return yield* body({
        shared,
        rpc,
        call: (principal, name, args = {}) =>
          rpc(principal, "tools/call", { name, arguments: args }),
        principal: (scope, draftId) =>
          Effect.map(store.authenticate(TOKEN, TOKEN), (identity) => ({
            scope,
            identity: {
              ...identity,
              apiKeyScope: scope,
              ...(draftId === undefined ? {} : { draftId, threadId: "thread-1" }),
            },
            draftId,
          })).pipe(Effect.orDie),
      });
    }).pipe(Effect.provide(layer));
  });

const created = (reply: Rpc): string => String(reply.body.result.structuredContent.artifact.id);

/** A JSON-RPC error or a tool result that carries `isError`. */
const failed = (reply: Rpc): boolean =>
  reply.status !== 200 || reply.body.error !== undefined || reply.body.result?.isError === true;

const toolNames = (reply: Rpc): ReadonlyArray<string> =>
  (reply.body.result.tools as ReadonlyArray<{ readonly name: string }>)
    .map((tool) => tool.name)
    .sort();

describe("/mcp cartridge tools", () => {
  it.effect("hides prompt templates and private tag matches outside their grants", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const owner = yield* rig.principal("rw");
            const other: Principal = {
              ...owner,
              identity: {
                ...owner.identity,
                accountId: "guest",
              },
            };
            yield* rig.shared.store.ensureAccount("guest", "Guest");
            yield* rig.shared.store.upsertPrincipal({
              issuer: "https://id.example.com",
              subject: "guest",
              accountId: "guest",
              email: "guest@example.test",
              emailVerified: true,
              displayName: "Guest",
              groups: [],
              instanceRole: null,
              workspaces: {},
            });
            const saved = yield* rig.call(owner, "upsert_prompt", {
              title: "Recipe",
              tags: ["confidential"],
              body: "Bake bread",
              whenToUse: "Morning",
            });
            const draftId = saved.body.result.structuredContent.draftId;
            const lookup = () => rig.rpc(other, "prompts/get", { name: draftId });
            assert.deepStrictEqual((yield* rig.rpc(other, "prompts/list")).body.result.prompts, []);
            assert.deepStrictEqual(
              (yield* lookup()).body.error,
              (yield* rig.rpc(other, "prompts/get", { name: "missing" })).body.error,
            );
            assert.isTrue(failed(yield* rig.call(other, "get_prompt", { draftId })));
            yield* rig.shared.store.addGrant(
              draftId,
              "email",
              "guest@example.test",
              "viewer",
              "local",
            );
            assert.strictEqual(
              (yield* lookup()).body.result.messages[0].content.text,
              "Bake bread",
            );
            const list = (query: string) =>
              Effect.map(
                rig.call(other, "list_prompts", { query }),
                (r) => r.body.result.structuredContent.prompts,
              );
            assert.deepStrictEqual(yield* list("confidential"), []);
            assert.deepStrictEqual((yield* list("bread"))[0].tags, []);
            assert.strictEqual(
              (yield* rig.call(other, "patch_prompt", { draftId, body: "Overwrite" })).status,
              403,
            );
            assert.strictEqual(
              (yield* rig.call(other, "upsert_prompt", {
                draftId,
                body: "Overwrite",
                whenToUse: "Now",
              })).status,
              403,
            );
            for (const method of ["upsert_document", "patch_document", "delete_document"]) {
              const args = { ref: draftId, path: "prompt", data: {} };
              assert.strictEqual((yield* rig.call(owner, method, args)).status, 403, method);
            }
            assert.strictEqual(
              (yield* lookup()).body.result.messages[0].content.text,
              "Bake bread",
            );
          }),
        );
      }),
    ),
  );

  it.effect(
    "pages both prompt lists past 5,001 older artifacts and skips inaccessible prompts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(FIXED_NOW);
          const dir = yield* tempDir;
          yield* withRig(dir, false, (rig) =>
            Effect.gen(function* () {
              const owner = yield* rig.principal("rw");
              const reader: Principal = {
                ...owner,
                identity: { ...owner.identity, accountId: "reader" },
              };
              // Fill the general artifact list before any prompt exists.
              yield* rig.shared.store.db.run(
                `WITH RECURSIVE pages(n) AS (
                   VALUES (1) UNION ALL SELECT n + 1 FROM pages WHERE n < 5001
                 )
                 INSERT INTO drafts (draft_id, account_id, kind, artifact_type, doc)
                 SELECT 'page' || n, 'other', 'site', 'page',
                        json_object('draftId', 'page' || n, 'accountId', 'other', 'visibility', 'private')
                 FROM pages`,
              );
              const ids: string[] = [];
              for (let i = 0; i < 102; i++) {
                const visible = i % 2 !== 0;
                const saved = yield* rig.call(owner, "upsert_prompt", {
                  title: String(i),
                  body: "Check",
                  whenToUse: "Review",
                  visibility: visible ? "authenticated" : "private",
                });
                if (visible) ids.push(saved.body.result.structuredContent.draftId);
              }
              ids.sort();
              for (const method of ["prompts/list", "list_prompts"]) {
                const list = (cursor?: string) =>
                  method === "prompts/list"
                    ? Effect.map(rig.rpc(reader, method, { cursor }), (r) => r.body.result)
                    : Effect.map(
                        rig.call(reader, method, { cursor, query: "Check" }),
                        (r) => r.body.result.structuredContent,
                      );
                const field = method === "prompts/list" ? "name" : "draftId";
                const first = yield* list();
                assert.deepStrictEqual(
                  first.prompts.map((p: Record<string, string>) => p[field]),
                  ids.slice(0, 50),
                  method,
                );
                assert.strictEqual(first.nextCursor, ids[49], method);
                const last = yield* list(first.nextCursor);
                assert.deepStrictEqual(
                  last.prompts.map((p: Record<string, string>) => p[field]),
                  ids.slice(50),
                  method,
                );
                assert.isUndefined(last.nextCursor, method);
              }
            }),
          );
        }),
      ),
    15000,
  );

  it.effect("lists the cartridge tools by scope and hides aliases", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const rw = yield* rig.principal("rw");
            const ro = yield* rig.principal("ro");
            const all = toolNames(yield* rig.rpc(rw, "tools/list"));
            assert.strictEqual(all.filter((name) => name.startsWith("pressbed_")).length, 0);
            assert.isTrue(all.includes("create_artifact"));
            assert.isAtMost(all.length, 40);
            const readOnly = toolNames(yield* rig.rpc(ro, "tools/list"));
            assert.isFalse(readOnly.includes("create_artifact"));
            assert.isFalse(readOnly.includes("move_draft_to_trash"));
            assert.isTrue(readOnly.includes("get_artifact"));
            assert.isTrue(readOnly.includes("list_documents"));
          }),
        );
      }),
    ),
  );

  it.effect("runs a cartridge write for a rw key and refuses it for a ro key", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const rw = yield* rig.principal("rw");
            const ro = yield* rig.principal("ro");
            const refused = yield* rig.call(ro, "artifact_create", { title: "No" });
            assert.strictEqual(refused.status, 403);
            const made = yield* rig.call(rw, "artifact_create", { title: "Yes", type: "doc" });
            assert.strictEqual(made.status, 200, JSON.stringify(made.body));
            assert.isFalse(made.body.result.isError);
            const ref = created(made);
            const seen = yield* rig.call(ro, "artifact_get", { ref });
            assert.strictEqual(seen.body.result.structuredContent.artifact.title, "Yes");
          }),
        );
      }),
    ),
  );

  it.effect("admits a cartridge write through the write fence", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, true, (rig) =>
          Effect.gen(function* () {
            const rw = yield* rig.principal("rw");
            const refused = yield* rig.call(rw, "artifact_create", { title: "Fenced" });
            assert.isTrue(refused.body.result.isError);
            assert.include(refused.body.result.content[0].text, "read-only");
            const listed = yield* rig.call(rw, "artifact_list");
            assert.strictEqual(listed.body.result.structuredContent.artifacts.length, 0);
            // Reads still run while the fence is on.
            assert.isFalse(listed.body.result.isError);
          }),
        );
      }),
    ),
  );
});

describe("/mcp turn scope", () => {
  it.effect("lists only the allowed tools and never reaches ro or rw logic", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const turn = yield* rig.principal("turn", "draft-x");
            const names = toolNames(yield* rig.rpc(turn, "tools/list"));
            assert.deepStrictEqual(
              names,
              [
                "get_artifact",
                "list_versions",
                "read_file",
                "commit_version",
                "get_document",
                "list_documents",
                "upsert_document",
                "patch_document",
                "list_comments",
                "reply_comment",
                "set_comment_resolved",
                "get_chat",
                "reply_chat",
              ].sort(),
            );
            for (const method of ["prompts/list", "prompts/get"]) {
              assert.strictEqual((yield* rig.rpc(turn, method, { name: "draft-x" })).status, 403);
            }
            for (const banned of ["list_artifacts", "create_artifact", "delete_artifact"]) {
              assert.isFalse(names.includes(banned), banned);
            }
            assert.isFalse(names.some((name) => name.startsWith("pressbed_")));
          }),
        );
      }),
    ),
  );

  it.effect("refuses a tool outside the allow-list with 403", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const turn = yield* rig.principal("turn", "draft-x");
            for (const name of [
              "list_prompts",
              "get_prompt",
              "upsert_prompt",
              "patch_prompt",
              "create_artifact",
              "list_drafts",
              "pressbed_list",
              "pressbed_trash",
              "artifact_list",
              "artifact_create",
              "artifact_delete",
              "artifact_update",
            ]) {
              const reply = yield* rig.call(turn, name, { ref: "draft-x" });
              assert.strictEqual(reply.status, 403, name);
            }
          }),
        );
      }),
    ),
  );

  it.effect("binds the turn to its own draft and answers 404 for any other", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const rw = yield* rig.principal("rw");
            const mine = created(yield* rig.call(rw, "artifact_create", { title: "Mine" }));
            const other = created(yield* rig.call(rw, "artifact_create", { title: "Other" }));
            const turn = yield* rig.principal("turn", mine);
            const own = yield* rig.call(turn, "get_artifact", { ref: mine });
            assert.strictEqual(own.status, 200);
            assert.isFalse(own.body.result.isError);
            const wrote = yield* rig.call(turn, "artifact_doc_put", {
              ref: mine,
              path: "notes/a",
              data: { ok: true },
            });
            assert.isFalse(wrote.body.result.isError, JSON.stringify(wrote.body));
            const foreignRead = yield* rig.call(turn, "artifact_get", { ref: other });
            assert.strictEqual(foreignRead.status, 404);
            const foreignWrite = yield* rig.call(turn, "artifact_doc_put", {
              ref: other,
              path: "notes/a",
              data: { ok: false },
            });
            assert.strictEqual(foreignWrite.status, 404);
            const unknown = yield* rig.call(turn, "artifact_get", { ref: "no-such-draft" });
            assert.strictEqual(unknown.status, 404);
            const noRef = yield* rig.call(turn, "artifact_doc_list", {});
            assert.strictEqual(noRef.status, 404);
          }),
        );
      }),
    ),
  );

  it.effect("fails closed for a turn token with no draft", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const rw = yield* rig.principal("rw");
            const ref = created(yield* rig.call(rw, "artifact_create", { title: "Mine" }));
            const unbound = yield* rig.principal("turn");
            const reply = yield* rig.call(unbound, "artifact_get", { ref });
            assert.strictEqual(reply.status, 404);
          }),
        );
      }),
    ),
  );

  it.effect("keeps a turn from copying another artifact's files into its own", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const rw = yield* rig.principal("rw");
            const mine = created(yield* rig.call(rw, "artifact_create", { title: "Mine" }));
            const other = created(yield* rig.call(rw, "artifact_create", { title: "Other" }));
            const seeded = yield* rig.call(rw, "artifact_commit", {
              ref: other,
              files: { "secret.json": "{}" },
            });
            assert.isFalse(seeded.body.result.isError, JSON.stringify(seeded.body));
            const turn = yield* rig.principal("turn", mine);
            const stolen = yield* rig.call(turn, "artifact_commit", {
              ref: mine,
              copy: [`exfil.json=${other}:secret.json`],
            });
            assert.isTrue(failed(stolen), JSON.stringify(stolen.body));
            const files = yield* rig.call(rw, "artifact_get", { ref: mine });
            assert.notInclude(JSON.stringify(files.body), "exfil.json");
            const read = yield* rig.call(rw, "artifact_read_file", {
              ref: mine,
              path: "exfil.json",
            });
            assert.isTrue(failed(read), JSON.stringify(read.body));
            // The turn still writes its own artifact.
            const own = yield* rig.call(turn, "artifact_commit", {
              ref: mine,
              files: { "a.txt": "a" },
            });
            assert.isFalse(own.body.result.isError, JSON.stringify(own.body));
            // The same copy is fine for a full-scope key, so the turn scope is what stops it.
            const allowed = yield* rig.call(rw, "artifact_commit", {
              ref: mine,
              base: 1,
              copy: [`ok.json=${other}:secret.json`],
            });
            assert.isFalse(failed(allowed), JSON.stringify(allowed.body));
          }),
        );
      }),
    ),
  );

  it.effect("refuses a deleted or expired artifact on every key scope", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const rw = yield* rig.principal("rw");
            const store = rig.shared.store;
            for (const [key, stamp] of [
              ["deletedAt", "2026-11-01T00:00:00Z"],
              ["expiresAt", "2026-11-28T00:00:00Z"],
            ] as const) {
              const id = created(yield* rig.call(rw, "artifact_create", { title: key }));
              const live = yield* rig.call(rw, "artifact_get", { ref: id });
              assert.isFalse(live.body.result.isError);
              yield* store.db
                .run(`UPDATE drafts SET doc = json_set(doc, '$.${key}', ?) WHERE draft_id = ?`, [
                  stamp,
                  id,
                ])
                .pipe(Effect.orDie);
              const turn = yield* rig.principal("turn", id);
              for (const who of [rw, turn]) {
                const read = yield* rig.call(who, "artifact_get", { ref: id });
                assert.isTrue(failed(read), key);
                const write = yield* rig.call(who, "artifact_doc_put", {
                  ref: id,
                  path: "n/a",
                  data: {},
                });
                assert.isTrue(failed(write), key);
              }
            }
          }),
        );
      }),
    ),
  );

  it.effect("lets a turn read files its artifact inherits from a type layer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* withRig(dir, false, (rig) =>
          Effect.gen(function* () {
            const rw = yield* rig.principal("rw");
            const base = created(
              yield* rig.call(rw, "artifact_create", { title: "Base", type: "type" }),
            );
            const seeded = yield* rig.call(rw, "artifact_commit", {
              ref: base,
              files: { "base.txt": "inherited" },
            });
            assert.isFalse(failed(seeded), JSON.stringify(seeded.body));
            const layered = created(
              yield* rig.call(rw, "artifact_create", { title: "Layered", layer: base }),
            );
            const unrelated = created(yield* rig.call(rw, "artifact_create", { title: "Other" }));
            const secret = yield* rig.call(rw, "artifact_commit", {
              ref: unrelated,
              files: { "secret.json": "{}" },
            });
            assert.isFalse(failed(secret), JSON.stringify(secret.body));
            const turn = yield* rig.principal("turn", layered);
            const read = yield* rig.call(turn, "artifact_read_file", {
              ref: layered,
              path: "base.txt",
            });
            assert.isFalse(failed(read), JSON.stringify(read.body));
            assert.include(JSON.stringify(read.body), "inherited");
            const echoed = yield* rig.call(turn, "artifact_commit", {
              ref: layered,
              files: { "project/own.txt": "mine" },
            });
            assert.isFalse(failed(echoed), JSON.stringify(echoed.body));
            // Neither the base nor another draft is a copy source for the turn. Each copy lands in a
            // valid `project/` path, and a full-scope key makes the same copy, so only the scope fails.
            let head = 1;
            for (const [entry, to] of [
              [`project/exfil.json=${unrelated}:secret.json`, "project/exfil.json"],
              [`project/exfil.txt=${base}:base.txt`, "project/exfil.txt"],
            ] as const) {
              const stolen = yield* rig.call(turn, "artifact_commit", {
                ref: layered,
                base: head,
                copy: [entry],
              });
              assert.isTrue(failed(stolen), JSON.stringify(stolen.body));
              const allowed = yield* rig.call(rw, "artifact_commit", {
                ref: layered,
                base: head,
                copy: [entry],
              });
              assert.isFalse(failed(allowed), JSON.stringify(allowed.body));
              head += 1;
              const landed = yield* rig.call(rw, "artifact_read_file", { ref: layered, path: to });
              assert.isFalse(failed(landed), JSON.stringify(landed.body));
            }
            const direct = yield* rig.call(turn, "artifact_get", { ref: base });
            assert.isTrue(failed(direct), JSON.stringify(direct.body));
          }),
        );
      }),
    ),
  );
});
