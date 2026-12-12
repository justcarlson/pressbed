import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import * as brand from "../src/brand.ts";

describe("brand compatibility", () => {
  // Issued view tokens are signed with this label. A change would invalidate every live token.
  it("keeps the permanent KDF labels", () => {
    assert.strictEqual(brand.kdfPurposeLabel("view"), "tailplan-view-v1");
    assert.strictEqual(new TextDecoder().decode(brand.SESSION_SECRET_LABEL), "tailplan-session-v1");
  });

  it.effect("warns once per legacy suffix", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const options = {
        environ: { TAILPLAN_X: "v" },
        warn: (message: string) => Effect.sync(() => void warnings.push(message)),
        warnedKeys: new Set<string>(),
      };
      assert.strictEqual(yield* brand.resolveEnv("X", options), "v");
      assert.strictEqual(yield* brand.resolveEnv("X", options), "v");
      assert.deepStrictEqual(warnings, ["TAILPLAN_X is deprecated; use PRESSBED_X instead"]);
    }),
  );

  it("reads the legacy cookie when the new one is missing or empty", () => {
    assert.deepStrictEqual(brand.resolveCookie({ p: "x", l: "y" }, "p", "l"), Option.some("x"));
    assert.deepStrictEqual(brand.resolveCookie({ p: "", l: "y" }, "p", "l"), Option.some("y"));
    assert.isTrue(Option.isNone(brand.resolveCookie({}, "p", "l")));
  });
});
