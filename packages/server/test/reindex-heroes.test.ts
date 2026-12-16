/** The flags of `pressbed-server reindex-heroes`. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { parseReindexHeroesArgs } from "../src/reindex-heroes.ts";

describe("parseReindexHeroesArgs", () => {
  it.effect("reads the storage flags, force and the counts in both forms", () =>
    Effect.sync(() => {
      const parsed = parseReindexHeroesArgs([
        "--data-dir",
        "/srv/data",
        "--blob-dir=/srv/blobs",
        "--force",
        "--limit",
        "50",
        "--batch-size=10",
      ]);
      assert.deepStrictEqual(parsed, {
        storage: ["--data-dir=/srv/data", "--blob-dir=/srv/blobs"],
        options: { force: true, limit: 50, batchSize: 10 },
      });
    }),
  );

  it.effect("accepts no flags at all", () =>
    Effect.sync(() => {
      const parsed = parseReindexHeroesArgs([]);
      assert.isFalse("usage" in parsed);
      assert.deepStrictEqual("options" in parsed ? parsed.options.force : undefined, undefined);
    }),
  );

  it.effect("refuses a bad count, a missing value and an unknown flag", () =>
    Effect.sync(() => {
      for (const argv of [
        ["--limit", "0"],
        ["--limit", "-4"],
        ["--limit", "ten"],
        ["--batch-size=1.5"],
        ["--limit"],
        ["--data-dir", "--force"],
        ["--everything"],
        ["stray"],
      ]) {
        assert.isTrue("usage" in parseReindexHeroesArgs(argv), argv.join(" "));
      }
    }),
  );
});
