import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import {
  Approval,
  ApprovalDenied,
  AuthorizationDenied,
  Authorize,
  CallWatch,
  CurrentSurface,
  defineContract,
  implement,
} from "../src/index.ts";
import { admin, adminContract, cliOnly, httpOnly, surface } from "./fixtures.ts";

const watchInto = (log: string[]) =>
  CallWatch.of({
    around: (contract, _input, run) =>
      Effect.gen(function* around() {
        log.push(`watch:start:${contract.name}`);
        return yield* run.pipe(Effect.ensuring(Effect.sync(() => log.push("watch:end"))));
      }),
  });

const gateInto = (log: string[]) =>
  Layer.mergeAll(
    Layer.succeed(
      Authorize,
      Authorize.of({
        authorize: ({ action, surface: from }) =>
          Effect.sync(() => {
            log.push(`authorize:${action}:${from}`);
          }),
      }),
    ),
    Layer.succeed(
      Approval,
      Approval.of({
        approve: (name) =>
          Effect.sync(() => {
            log.push(`approve:${name}`);
          }),
      }),
    ),
  );

const decodeDenied = Schema.decodeUnknownSync(AuthorizationDenied);
const isApprovalDenied = Schema.is(ApprovalDenied);

const verdictOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((denied) => decodeDenied(denied).verdict),
  );

describe("implement", () => {
  it.effect("runs CallWatch -> CurrentSurface -> Authorize -> Approval -> handler", () =>
    Effect.gen(function* order() {
      const log: string[] = [];
      const handled = implement(adminContract, ({ id }) =>
        Effect.gen(function* handler() {
          log.push(`handler:${yield* CurrentSurface}`);
          return { revoked: id };
        }),
      );

      const result = yield* handled
        .handler({ id: "k1" })
        .pipe(
          Effect.provideService(CurrentSurface, "mcp"),
          Effect.provide(gateInto(log)),
          Effect.provideService(CallWatch, watchInto(log)),
        );

      assert.deepStrictEqual(result, { revoked: "k1" });
      assert.deepStrictEqual(log, [
        "watch:start:admin",
        "authorize:keys:admin:mcp",
        "approve:admin",
        "handler:mcp",
        "watch:end",
      ]);
    }),
  );

  it.effect("skips Authorize for a contract without authorization", () =>
    Effect.gen(function* open() {
      const log: string[] = [];
      const result = yield* surface
        .handler({})
        .pipe(Effect.provideService(CallWatch, watchInto(log)));

      assert.deepStrictEqual(result, { surface: "http" });
      assert.deepStrictEqual(log, ["watch:start:surface", "watch:end"]);
    }),
  );

  it.effect("stops at a denied Authorize before Approval and the handler", () =>
    Effect.gen(function* denied() {
      const log: string[] = [];
      const verdict = yield* admin
        .handler({ id: "k1" })
        .pipe(
          Effect.provide(Layer.mergeAll(Authorize.denyAll, Approval.allowAll)),
          Effect.provideService(CallWatch, watchInto(log)),
          verdictOf,
        );

      assert.strictEqual(verdict, "forbidden");
      assert.deepStrictEqual(log, ["watch:start:admin", "watch:end"]);
    }),
  );

  it.effect("remaps an Authorize failure to a fixed refusal", () =>
    Effect.gen(function* remap() {
      const unauthenticated = Layer.succeed(
        Authorize,
        Authorize.of({
          authorize: ({ capabilityName }) =>
            Effect.fail(
              new AuthorizationDenied({
                capabilityName,
                reason: "private detail that must not leak",
                verdict: "unauthenticated",
              }),
            ),
        }),
      );
      const denied = yield* admin
        .handler({ id: "k1" })
        .pipe(Effect.provide(Layer.mergeAll(unauthenticated, Approval.allowAll)), Effect.flip);

      assert.strictEqual(decodeDenied(denied).verdict, "unauthenticated");
      assert.strictEqual(decodeDenied(denied).reason, "Authentication is required");
    }),
  );

  it.effect("fails with ApprovalDenied when approval is refused", () =>
    Effect.gen(function* refused() {
      const denied = yield* admin
        .handler({ id: "k1" })
        .pipe(Effect.provide(Layer.mergeAll(Authorize.allowAll, Approval.denyAll)), Effect.flip);

      assert.strictEqual(denied.reason, "Approval is required");
      assert.isTrue(isApprovalDenied(denied));
    }),
  );

  it.effect("refuses a surface that the authorization spec excludes", () =>
    Effect.gen(function* surfaces() {
      const verdict = yield* httpOnly
        .handler({})
        .pipe(
          Effect.provide(Authorize.allowAll),
          Effect.provideService(CurrentSurface, "cli"),
          verdictOf,
        );
      assert.strictEqual(verdict, "forbidden");

      const allowed = yield* httpOnly.handler({}).pipe(Effect.provide(Authorize.allowAll));
      assert.deepStrictEqual(allowed, { ok: true });
    }),
  );

  it.effect("refuses a surface the contract does not list, even without authorization", () =>
    Effect.gen(function* contractSurfaces() {
      const onHttp = yield* cliOnly.handler({}).pipe(verdictOf);
      const onMcp = yield* cliOnly
        .handler({})
        .pipe(Effect.provideService(CurrentSurface, "mcp"), verdictOf);
      assert.strictEqual(onHttp, "forbidden");
      assert.strictEqual(onMcp, "forbidden");

      const onCli = yield* cliOnly.handler({}).pipe(Effect.provideService(CurrentSurface, "cli"));
      assert.deepStrictEqual(onCli, { ok: true });
    }),
  );

  it.effect("does not run the handler for a refused surface", () =>
    Effect.gen(function* noHandler() {
      const calls: Array<string> = [];
      const guarded = implement(
        defineContract("guarded", {
          description: "CLI only",
          failure: Schema.Never,
          input: Schema.Struct({}),
          output: Schema.Void,
          surfaces: ["cli"],
        }),
        () =>
          Effect.sync(() => {
            calls.push("handler");
          }),
      );

      yield* guarded.handler({}).pipe(verdictOf);
      assert.deepStrictEqual(calls, []);
    }),
  );

  it("defaults a contract to all surfaces and no http route", () => {
    const contract = defineContract("plain", {
      description: "Plain",
      failure: Schema.Never,
      input: Schema.Struct({}),
      output: Schema.Void,
    });

    assert.deepStrictEqual(contract.surfaces, ["http", "cli", "mcp"]);
    assert.isUndefined(contract.http);
    assert.isFalse(contract.annotations.readOnly);
  });
});
