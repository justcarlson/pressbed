/**
 * The artifact cartridge can be switched off, removed or destroyed without harm to the server:
 * a disabled or removed cartridge serves nothing and the routes fall through; `destroyed` deletes
 * the cartridge's rows and never a table, so the schema version does not change.
 */
/* oxlint-disable typescript/no-explicit-any -- capability results are read loosely in a test */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import {
  artifactCartridge,
  destroyArtifactCartridge,
  mcpToolSpecs,
  runCapability,
  servedCapabilities,
} from "../src/cartridges.ts";
import type { HostCaller, HostEnv } from "../src/cartridges.ts";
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
});
