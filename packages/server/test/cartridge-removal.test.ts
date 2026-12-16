/**
 * The artifact cartridge can be switched off, removed or destroyed without harm to the server:
 * a disabled or removed cartridge serves nothing and the routes fall through; `destroyed` deletes
 * the cartridge's rows and never a table, so the schema version does not change.
 */
/* oxlint-disable typescript/no-explicit-any -- capability results are read loosely in a test */
import { assert, describe, it } from "@effect/vitest";
import { destroyCartridge } from "@pressbed/capability";
import type { RowPurge } from "@pressbed/capability";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { agentChatCartridge } from "@pressbed/agent-chat";
import { commentsCartridge } from "@pressbed/comments";
import {
  artifactCartridge,
  defaultCartridges,
  destroyArtifactCartridge,
  destroyCartridgeOf,
  destroyEventsCartridge,
  editorsCartridgeOf,
  eventsCartridge,
  destroyStaticExportCartridge,
  mcpToolSpecs,
  runCapability,
  servedCapabilities,
} from "../src/cartridges.ts";
import type { HostCaller, HostEnv } from "../src/cartridges.ts";
import { recordHeartbeat } from "@pressbed/realtime";
import { makeArtifactRoutes } from "../src/http/routes/artifacts.ts";
import { AuthConfig } from "../src/store/rbac.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { Store } from "../src/store/store.ts";
import { auditCapture, FIXED_NOW, storeLayer, tempDir } from "./support/harness.ts";

const OWNER: HostCaller = { identity: { accountId: "local" } };
const TABLES = ["artifact_docs", "artifact_search", "artifact_events", "artifact_state"];

const count = (env: HostEnv, table: string) =>
  env.store.db.get<{ readonly n: number | bigint }>(`SELECT count(*) AS n FROM ${table}`).pipe(
    Effect.orDie,
    Effect.map((row) => Number(row?.n ?? 0)),
  );

const withEnv = <A, E>(body: (env: HostEnv) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW);
      const dir = yield* tempDir;
      const capture = auditCapture();
      return yield* Effect.gen(function* () {
        const store = yield* Store;
        return yield* body({
          store,
          auth: new AuthConfig(),
          kdf: (purpose) => `test-key-${purpose}`,
          limits: {
            maxBlobBytes: 1024 * 1024,
            storageQuotaBytes: 0,
            blobGcGraceSeconds: 172_800,
            trashRetentionDays: 30,
          },
        });
      }).pipe(Effect.provide(storeLayer(join(dir, "data"), capture)));
    }),
  );

const call = (env: HostEnv, name: string, input: unknown) => {
  const capability = servedCapabilities().find((c) => c.contract.name === name);
  assert.isDefined(capability, name);
  return runCapability(env, OWNER, capability!, input as never).pipe(
    Effect.orDie,
  ) as Effect.Effect<any>;
};

const seed = (env: HostEnv) =>
  Effect.gen(function* () {
    const made = yield* call(env, "artifact_create", { title: "Gone soon" });
    const ref = String(made.artifact.id);
    yield* call(env, "artifact_commit", { ref, base: 0, files: { "a.txt": "a" } });
    yield* call(env, "artifact_doc_put", { ref, path: "notes/a", data: { text: "hello" } });
    yield* call(env, "artifact_doc_put", { ref, path: "users/local/p", data: 1 });
    return ref;
  });

describe("editors cartridge removal", () => {
  it("serves no capability in any disposition, so removing it never changes a route", () => {
    for (const disposition of ["enabled", "disabled", "removed", "destroyed"] as const) {
      const cartridge = editorsCartridgeOf(disposition);
      assert.strictEqual(cartridge.id, "editors", disposition);
      assert.deepEqual(servedCapabilities([cartridge]), [], disposition);
    }
    // Alongside the artifact cartridge, the served set is the artifact cartridge's alone.
    assert.deepEqual(
      servedCapabilities([artifactCartridge("enabled"), editorsCartridgeOf("enabled")]).map(
        (c) => c.contract.name,
      ),
      servedCapabilities([artifactCartridge("enabled")]).map((c) => c.contract.name),
    );
  });

  it.effect(
    "destroys no row of its own, so a destroy leaves every table and the version alone",
    () =>
      withEnv((env) =>
        Effect.gen(function* () {
          yield* seed(env);
          const before = yield* Effect.forEach(TABLES, (table) => count(env, table));
          const touched: Array<string> = [];
          const purge: RowPurge = {
            deleteWhere: (table) => Effect.sync(() => touched.push(table)).pipe(Effect.as(0)),
            deleteByPrefix: (table) => Effect.sync(() => touched.push(table)).pipe(Effect.as(0)),
          };
          for (const disposition of ["enabled", "disabled", "removed", "destroyed"] as const) {
            yield* destroyCartridge(editorsCartridgeOf(disposition), purge);
          }
          assert.deepEqual(touched, []);
          assert.deepEqual(yield* Effect.forEach(TABLES, (table) => count(env, table)), before);
          // The host's own destroy runs the editors cartridge too and keeps the schema version.
          yield* destroyCartridgeOf(env, editorsCartridgeOf("destroyed"));
          const version = yield* env.store.db
            .get<{ readonly user_version: number | bigint }>("PRAGMA user_version")
            .pipe(Effect.orDie);
          assert.strictEqual(Number(version?.user_version), SCHEMA_VERSION);
        }),
      ),
  );
});

describe("artifact cartridge removal", () => {
  it("serves its capabilities only while enabled", () => {
    assert.isAbove(servedCapabilities([artifactCartridge("enabled")]).length, 10);
    assert.strictEqual(
      mcpToolSpecs(servedCapabilities([artifactCartridge("enabled")])).length > 10,
      true,
    );
    for (const disposition of ["disabled", "removed", "destroyed"] as const) {
      const served = servedCapabilities([artifactCartridge(disposition)]);
      assert.deepEqual(served, [], disposition);
      assert.deepEqual(mcpToolSpecs(served), [], disposition);
    }
  });

  it.effect("falls through to the rest of the server when nothing is served", () =>
    Effect.gen(function* () {
      const none = makeArtifactRoutes(servedCapabilities([artifactCartridge("removed")]));
      for (const [method, path] of [
        ["GET", "/api/a"],
        ["POST", "/api/a"],
        ["GET", "/api/v2/openapi.json"],
        ["GET", "/api/drafts"],
      ] as const) {
        assert.isUndefined(yield* none.handle({} as never, method, path), `${method} ${path}`);
      }
    }),
  );

  it.effect("keeps the rows when the cartridge is enabled, disabled or removed", () =>
    withEnv((env) =>
      Effect.gen(function* () {
        yield* seed(env);
        const before = yield* Effect.forEach(TABLES, (table) => count(env, table));
        assert.isAbove(before[0] ?? 0, 0);
        for (const disposition of ["enabled", "disabled", "removed"] as const) {
          yield* destroyArtifactCartridge(env, disposition);
        }
        assert.deepEqual(yield* Effect.forEach(TABLES, (table) => count(env, table)), before);
      }),
    ),
  );

  it.effect("deletes rows and no table when destroyed, and leaves the schema version alone", () =>
    withEnv((env) =>
      Effect.gen(function* () {
        yield* seed(env);
        yield* destroyArtifactCartridge(env, "destroyed");
        for (const table of TABLES) {
          assert.strictEqual(yield* count(env, table), 0, table);
        }
        const names = yield* env.store.db
          .all<{ readonly name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?, ?)",
            TABLES,
          )
          .pipe(Effect.orDie);
        assert.deepEqual(names.map((row) => row.name).sort(), [...TABLES].sort());
        const version = yield* env.store.db
          .get<{ readonly user_version: number | bigint }>("PRAGMA user_version")
          .pipe(Effect.orDie);
        assert.strictEqual(Number(version?.user_version), SCHEMA_VERSION);
        // The tables still work: an artifact made now keeps its documents.
        const again = yield* seed(env);
        const doc = yield* call(env, "artifact_doc_get", { ref: again, path: "notes/a" });
        assert.deepEqual(doc.doc.data, { text: "hello" });
      }),
    ),
  );

  it("serves the comment and chat capabilities with their cartridges", () => {
    const names = (disposition: "enabled" | "disabled" | "removed" | "destroyed") =>
      servedCapabilities(defaultCartridges(disposition)).map((c) => c.contract.name);
    const enabled = names("enabled");
    for (const name of [
      "comment_list",
      "comment_create",
      "comment_reply",
      "comment_resolve",
      "comment_send_agent",
      "chat_list",
      "chat_get",
      "chat_create",
      "chat_reply",
      "chat_retry",
    ]) {
      assert.include(enabled, name);
    }
    assert.deepEqual(servedCapabilities([commentsCartridge("removed")]), []);
    assert.deepEqual(servedCapabilities([agentChatCartridge("disabled")]), []);
    assert.deepEqual(names("destroyed"), []);
    // The cartridges share the one MCP budget with the built-in tools.
    assert.isAtMost(mcpToolSpecs(servedCapabilities()).length, 40);
  });

  it.effect("destroys only its own rows, and no table, when a sibling cartridge is destroyed", () =>
    withEnv((env) =>
      Effect.gen(function* () {
        const ref = yield* seed(env);
        yield* call(env, "comment_create", { ref, text: "note" });
        yield* call(env, "chat_create", { ref, host: "box", title: "Chat", text: "hi" });
        const paths = (prefix: string) =>
          env.store.db
            .all<{ readonly n: number | bigint }>(
              "SELECT count(*) AS n FROM artifact_docs WHERE path LIKE ?",
              [`${prefix}%`],
            )
            .pipe(
              Effect.orDie,
              Effect.map((rows) => Number(rows[0]?.n ?? 0)),
            );
        yield* call(env, "artifact_doc_put", { ref, path: "todo/list", data: { items: [] } });
        // The quota counters must name what is stored, so a destroy that drops rows recounts them.
        const counted = () =>
          Effect.gen(function* () {
            const state = yield* env.store.db
              .get<{
                readonly doc_count: number | bigint;
                readonly doc_bytes: number | bigint;
              }>("SELECT doc_count, doc_bytes FROM artifact_state WHERE draft_id = ?", [ref])
              .pipe(Effect.orDie);
            const actual = yield* env.store.db
              .get<{
                readonly n: number | bigint;
                readonly bytes: number | bigint;
              }>(
                "SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM artifact_docs WHERE draft_id = ?",
                [ref],
              )
              .pipe(Effect.orDie);
            return {
              state: { count: Number(state?.doc_count), bytes: Number(state?.doc_bytes) },
              actual: { count: Number(actual?.n), bytes: Number(actual?.bytes) },
            };
          });
        const total = yield* count(env, "artifact_docs");
        assert.strictEqual(yield* paths("_comments/"), 1);
        assert.strictEqual(yield* paths("_chats/"), 1);
        const before = yield* counted();
        assert.deepEqual(before.state, before.actual);
        for (const disposition of ["enabled", "disabled", "removed"] as const) {
          yield* destroyCartridgeOf(env, commentsCartridge(disposition));
          yield* destroyCartridgeOf(env, agentChatCartridge(disposition));
        }
        assert.strictEqual(yield* count(env, "artifact_docs"), total);
        assert.deepEqual((yield* counted()).state, before.state);
        yield* destroyCartridgeOf(env, commentsCartridge("destroyed"));
        assert.strictEqual(yield* paths("_comments/"), 0);
        assert.strictEqual(yield* paths("_chats/"), 1);
        assert.strictEqual(yield* count(env, "artifact_docs"), total - 1);
        const afterComments = yield* counted();
        assert.strictEqual(afterComments.actual.count, before.actual.count - 1);
        assert.deepEqual(afterComments.state, afterComments.actual);
        yield* destroyCartridgeOf(env, agentChatCartridge("destroyed"));
        assert.strictEqual(yield* paths("_chats/"), 0);
        assert.strictEqual(yield* count(env, "artifact_docs"), total - 2);
        const afterChats = yield* counted();
        assert.strictEqual(afterChats.actual.count, before.actual.count - 2);
        assert.deepEqual(afterChats.state, afterChats.actual);
        const tables = yield* env.store.db
          .all<{ readonly name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
            ["artifact_docs"],
          )
          .pipe(Effect.orDie);
        assert.strictEqual(tables.length, 1);
      }),
    ),
  );

  it.effect("destroys the static-export cartridge without touching a row or the schema", () =>
    withEnv((env) =>
      Effect.gen(function* () {
        yield* seed(env);
        const before = yield* Effect.forEach(TABLES, (table) => count(env, table));
        for (const disposition of ["enabled", "disabled", "removed", "destroyed"] as const) {
          yield* destroyStaticExportCartridge(env, disposition);
        }
        assert.deepEqual(yield* Effect.forEach(TABLES, (table) => count(env, table)), before);
        const version = yield* env.store.db
          .get<{ readonly user_version: number | bigint }>("PRAGMA user_version")
          .pipe(Effect.orDie);
        assert.strictEqual(Number(version?.user_version), SCHEMA_VERSION);
      }),
    ),
  );

  it("names all four cartridges in the default set", () => {
    const names = (disposition: "enabled" | "disabled" | "removed" | "destroyed") =>
      defaultCartridges(disposition).map((cartridge) => cartridge.name);
    assert.deepEqual(names("enabled"), [
      "Artifact documents",
      "Realtime events",
      "Artifact comments",
      "Agent chat",
    ]);
  });

  const EVENT_TABLES = ["artifact_events", "artifact_meta", "agent_machines"];

  it("serves no tools for the realtime cartridge in any disposition", () => {
    for (const disposition of ["enabled", "disabled", "removed", "destroyed"] as const) {
      assert.deepEqual(servedCapabilities([eventsCartridge(disposition)]), [], disposition);
    }
  });

  it.effect("keeps the event, meta and machine rows unless the cartridge is destroyed", () =>
    withEnv((env) =>
      Effect.gen(function* () {
        yield* seed(env);
        yield* env.store.db
          .run("INSERT OR REPLACE INTO artifact_meta (key, value) VALUES ('probe', '1')", [])
          .pipe(Effect.orDie);
        yield* recordHeartbeat(env.store.db, "local", "box-1", 1_000).pipe(Effect.orDie);
        const before = yield* Effect.forEach(EVENT_TABLES, (table) => count(env, table));
        for (const n of before) {
          assert.isAbove(n, 0);
        }
        for (const disposition of ["enabled", "disabled", "removed"] as const) {
          yield* destroyEventsCartridge(env, disposition);
        }
        assert.deepEqual(yield* Effect.forEach(EVENT_TABLES, (table) => count(env, table)), before);

        yield* destroyEventsCartridge(env, "destroyed");
        for (const table of EVENT_TABLES) {
          assert.strictEqual(yield* count(env, table), 0, table);
        }
        const names = yield* env.store.db
          .all<{ readonly name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?)",
            EVENT_TABLES,
          )
          .pipe(Effect.orDie);
        assert.deepEqual(names.map((row) => row.name).sort(), [...EVENT_TABLES].sort());
        const version = yield* env.store.db
          .get<{ readonly user_version: number | bigint }>("PRAGMA user_version")
          .pipe(Effect.orDie);
        assert.strictEqual(Number(version?.user_version), SCHEMA_VERSION);
        // The artifact tables are untouched by the realtime purge and keep working.
        assert.isAbove(yield* count(env, "artifact_docs"), 0);
      }),
    ),
  );
});
