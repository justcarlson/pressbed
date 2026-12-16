/**
 * A host rig for the cartridge tests: a real store, in this process, with one owner and callers of
 * every role. Other accounts exist only here: the black-box server knows the local account alone.
 */
/* oxlint-disable typescript/no-explicit-any -- capability results are read loosely in a test */
/* oxlint-disable executor/no-effect-escape-hatch -- the rig is a test edge: a store fault is a defect here */
import { assert } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { failureReply, runCapability, servedCapabilities } from "../../src/cartridges.ts";
import type { HostCaller, HostEnv } from "../../src/cartridges.ts";
import { AuthConfig } from "../../src/store/rbac.ts";
import { Store } from "../../src/store/store.ts";
import { auditCapture, FIXED_NOW, storeLayer, tempDir } from "./harness.ts";

export const CAPABILITIES = servedCapabilities();

export const testKdf = (purpose: string): string => `test-key-${purpose}`;

const limits = {
  maxBlobBytes: 1024 * 1024,
  storageQuotaBytes: 0,
  blobGcGraceSeconds: 172_800,
  trashRetentionDays: 30,
};

export interface Outcome {
  readonly ok: boolean;
  readonly value?: any;
  readonly status?: number;
  readonly body?: any;
}

export interface Rig {
  readonly env: HostEnv;
  readonly owner: HostCaller;
  readonly editor: HostCaller;
  readonly viewer: HostCaller;
  readonly commenter: HostCaller;
  readonly interactor: HostCaller;
  readonly stranger: HostCaller;
  readonly admin: HostCaller;
  readonly run: (caller: HostCaller, name: string, input: unknown) => Effect.Effect<Outcome>;
  readonly ok: (caller: HostCaller, name: string, input: unknown) => Effect.Effect<any>;
  readonly create: () => Effect.Effect<string>;
  readonly exec: (text: string, params: ReadonlyArray<string>) => Effect.Effect<unknown>;
  readonly rows: (
    text: string,
    params?: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<any>>;
}

export const caller = (accountId: string, extra: Record<string, unknown> = {}): HostCaller => ({
  identity: { accountId, email: `${accountId}@example.test`, emailVerified: true, ...extra },
});

export const runWith = (
  env: HostEnv,
  who: HostCaller,
  name: string,
  input: unknown,
): Effect.Effect<Outcome> => {
  const capability = CAPABILITIES.find((c) => c.contract.name === name);
  if (capability === undefined) {
    return Effect.die(`no capability ${name}`);
  }
  return runCapability(env, who, capability, input as never).pipe(
    Effect.match({
      onSuccess: (value): Outcome => ({ ok: true, value }),
      onFailure: (error): Outcome => {
        const reply = failureReply(error);
        return { ok: false, status: reply.status, body: reply.body };
      },
    }),
  );
};

const withRig = <A, E>(dir: string, body: (rig: Rig) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const capture = auditCapture();
    return yield* Effect.gen(function* () {
      const store = yield* Store;
      const env: HostEnv = { store, auth: new AuthConfig(), limits, kdf: testKdf };
      const owner = caller("local");
      const run = (who: HostCaller, name: string, input: unknown): Effect.Effect<Outcome> =>
        runWith(env, who, name, input);
      const ok = (who: HostCaller, name: string, input: unknown) =>
        run(who, name, input).pipe(
          Effect.map((outcome) => {
            assert.isTrue(outcome.ok, `${name}: ${JSON.stringify(outcome.body)}`);
            return outcome.value;
          }),
        );
      const create = () =>
        Effect.gen(function* () {
          const made = yield* ok(owner, "artifact_create", { title: "Notes" });
          const id = String(made.artifact.id);
          yield* store.addGrant(id, "email", "editor@example.test", "editor", "local");
          yield* store.addGrant(id, "email", "viewer@example.test", "viewer", "local");
          yield* store.addGrant(id, "email", "commenter@example.test", "commenter", "local");
          yield* store.addGrant(id, "email", "interactor@example.test", "interactor", "local");
          return id;
        }).pipe(Effect.orDie);
      return yield* body({
        env,
        owner,
        editor: caller("editor"),
        viewer: caller("viewer"),
        commenter: caller("commenter"),
        interactor: caller("interactor"),
        stranger: caller("stranger"),
        admin: caller("boss", { instanceRole: "admin" }),
        run,
        ok,
        create,
        exec: (text, params) => store.db.run(text, params as never).pipe(Effect.orDie),
        rows: (text, params = []) => store.db.all(text, params as never).pipe(Effect.orDie),
      });
    }).pipe(Effect.provide(storeLayer(join(dir, "data"), capture)));
  });

export const inRig = <A, E>(body: (rig: Rig) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW);
      const dir = yield* tempDir;
      return yield* withRig(dir, body);
    }),
  );
