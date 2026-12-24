import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { runVerificationEngine } from "../src/verify-engine/runner.ts";
import { devSpecimens } from "../src/verify-engine/specimens.ts";

describe("Pressbed end-user verification engine", () => {
  it.effect(
    "passes all product-level visual, contrast, alignment, and control-craft gates across light and dark modes",
    () =>
      Effect.promise(async () => {
        const result = await runVerificationEngine({
          specimens: devSpecimens(),
        });
        assert.isAbove(result.viewCount, 0);
        assert.deepStrictEqual(result.score.defects, []);
        assert.strictEqual(result.score.pixel_visibility_score, 1);
        assert.strictEqual(result.score.layout_alignment_score, 1);
        assert.strictEqual(result.score.control_craft_score, 1);
        assert.strictEqual(result.score.overall_score, 1);
      }),
    120_000,
  );
});
