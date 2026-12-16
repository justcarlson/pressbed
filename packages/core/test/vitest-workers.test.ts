import { assert, describe, it } from "@effect/vitest";
import { defaultMaxWorkers } from "../../../vitest.config.ts";

describe("default test workers", () => {
  // A 32-core host once ran 32 workers per check. Two checks at once then timed out random tests.
  it("stays bounded on large hosts and keeps two workers on small ones", () => {
    assert.deepStrictEqual(
      [1, 4, 8, 16, 24, 32, 128].map(defaultMaxWorkers),
      [2, 2, 2, 4, 6, 6, 6],
    );
  });
});
