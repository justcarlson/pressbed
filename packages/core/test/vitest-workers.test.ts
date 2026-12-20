import { assert, describe, it } from "@effect/vitest";
import { defaultMaxWorkers } from "../../../vitest.config.ts";

describe("default test workers", () => {
  // A 32-core host once ran 32 workers per check. Two checks at once then timed out random tests.
  // Smaller runners (such as 4-vCPU CI hosts) still use every core up to the cap.
  it("uses every core up to the cap and stays bounded on large hosts", () => {
    assert.deepStrictEqual(
      [1, 2, 4, 8, 16, 24, 32, 128].map(defaultMaxWorkers),
      [1, 2, 4, 6, 6, 6, 6, 6],
    );
  });
});
