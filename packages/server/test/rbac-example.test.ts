/**
 * `examples/rbac-policy.example.json` is the starter that the docs tell people to copy. It must
 * pass the real policy parser and give each listed principal the role the docs promise. A policy
 * that the server refuses at start would fail every new install, so this test guards the example.
 */
import { assert, describe, it } from "@effect/vitest";
import { RbacPolicyJson } from "@pressbed/core/schemas";
import { Effect, Exit, Schema } from "effect";
import example from "../../../examples/rbac-policy.example.json" with { type: "json" };
import { RBACPolicy } from "../src/store/rbac.ts";

// The same decoder that `RBACPolicy.load` uses: an unknown field is an error.
const decode = Schema.decodeUnknownEffect(RbacPolicyJson, { onExcessProperty: "error" });

const policy = Effect.gen(function* () {
  const data = yield* decode(JSON.stringify(example));
  return new RBACPolicy(data);
});

const claims = (email: string | null, groups: ReadonlyArray<string> = []) => ({
  email,
  emailVerified: email !== null,
  groups,
});

describe("examples/rbac-policy.example.json", () => {
  it.effect("parses with the real policy parser", () =>
    Effect.gen(function* () {
      const parsed = yield* policy;
      assert.isTrue(parsed.configured);
      assert.strictEqual(parsed.defaultWorkspace, "team");
    }),
  );

  it.effect("rejects the example when a field is unknown", () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(decode(JSON.stringify({ ...example, surprise: true })));
      assert.isTrue(Exit.isFailure(result));
    }),
  );

  it.effect("gives the owner email the admin roles", () =>
    Effect.gen(function* () {
      const roles = (yield* policy).resolve(claims("Owner@Example.com"));
      assert.strictEqual(roles?.instanceRole, "admin");
      assert.strictEqual(roles?.workspaces["team"], "admin");
    }),
  );

  it.effect("maps each group to its workspace role", () =>
    Effect.gen(function* () {
      const parsed = yield* policy;
      assert.strictEqual(parsed.resolve(claims(null, ["staff"]))?.workspaces["team"], "editor");
      assert.strictEqual(parsed.resolve(claims(null, ["readers"]))?.workspaces["team"], "viewer");
      assert.strictEqual(parsed.resolve(claims(null, ["auditors"]))?.instanceRole, "auditor");
    }),
  );

  it.effect("gives the Tailscale login the viewer role", () =>
    Effect.gen(function* () {
      const roles = (yield* policy).resolve({
        emailVerified: false,
        groups: [],
        tailscaleLogin: "alice@github",
      });
      assert.strictEqual(roles?.workspaces["team"], "viewer");
    }),
  );

  it.effect("denies a sign-in that no rule names", () =>
    Effect.gen(function* () {
      assert.isNull((yield* policy).resolve(claims("stranger@example.com", ["other"])));
    }),
  );
});
