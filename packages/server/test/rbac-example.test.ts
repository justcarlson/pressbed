/**
 * `examples/rbac-policy.example.json` is the starter that the docs tell people to copy. It must
 * pass the real policy parser. A policy that the server refuses at start would fail every new
 * install, so this test guards the example and the roles it promises.
 */
import { assert, describe, it } from "@effect/vitest";
import { RbacPolicyJson } from "@pressbed/core/schemas";
import { Effect, Schema } from "effect";
import example from "../../../examples/rbac-policy.example.json" with { type: "json" };
import { RBACPolicy } from "../src/store/rbac.ts";

// The same decoder that `RBACPolicy.load` uses: an unknown field is an error.
const decode = Schema.decodeUnknownEffect(RbacPolicyJson, { onExcessProperty: "error" });

const policy = Effect.gen(function* () {
  const data = yield* decode(JSON.stringify(example));
  return new RBACPolicy(data);
});

describe("examples/rbac-policy.example.json", () => {
  it.effect("parses with the real policy parser", () =>
    Effect.gen(function* () {
      const parsed = yield* policy;
      assert.isTrue(parsed.configured);
      assert.strictEqual(parsed.defaultWorkspace, "team");
    }),
  );

  it.effect("gives each starter principal the role the docs promise", () =>
    Effect.gen(function* () {
      const parsed = yield* policy;
      const claims = (groups: ReadonlyArray<string>) => ({
        email: null,
        emailVerified: false,
        groups,
      });
      assert.strictEqual(parsed.resolve(claims(["staff"]))?.workspaces["team"], "editor");
      assert.strictEqual(parsed.resolve(claims(["readers"]))?.workspaces["team"], "viewer");
      assert.isNull(parsed.resolve({ ...claims(["other"]), email: "stranger@example.com" }));
      assert.strictEqual(parsed.resolve(claims(["auditors"]))?.instanceRole, "auditor");
      const owner = parsed.resolve({
        email: "Owner@Example.com",
        emailVerified: true,
        groups: [],
      });
      assert.strictEqual(owner?.instanceRole, "admin");
      assert.strictEqual(owner?.workspaces["team"], "admin");
      const tailscale = parsed.resolve({
        emailVerified: false,
        groups: [],
        tailscaleLogin: "alice@github",
      });
      assert.strictEqual(tailscale?.workspaces["team"], "viewer");
    }),
  );
});
