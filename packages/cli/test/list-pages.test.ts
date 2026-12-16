/**
 * `pressbed list` never drops a draft silently: with no window it follows `hasMore` page by page,
 * and with `--limit`, `--offset` or `--page` it returns that one page.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { api } from "../../server/test/support/blackbox.ts";
import { listAllPages } from "../src/manage.ts";
import { Cli, cliLayer, exec, isRecord, put } from "./support/cli.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const draft = (index: number) => ({ draftId: `d${index}`, title: `Draft ${index}` });

describe("pressbed list paging", () => {
  it.effect("follows hasMore across pages and merges the drafts once each", () =>
    Effect.gen(function* () {
      const everything = Array.from({ length: 5 }, (_, index) => draft(index));
      // Page two repeats d1, as a draft that moved while the pages were read would.
      const pages = [everything.slice(0, 2), [everything[1], everything[2]], everything.slice(3)];
      const asked: Array<number> = [];
      const result = yield* listAllPages((offset) =>
        Effect.sync(() => {
          asked.push(offset);
          return { ok: true, drafts: pages[offset / 2], total: 5, offset, hasMore: offset < 4 };
        }),
      );
      assert.deepStrictEqual(asked, [0, 2, 4]);
      assert.deepStrictEqual(result["drafts"], everything);
      assert.strictEqual(result["hasMore"], false);
      assert.strictEqual(result["offset"], 0);
    }),
  );

  it.layer(cliLayer, { timeout: 120_000 })("against a real server", (it) => {
    it.effect(
      "lists every draft, or the one page that was asked for",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          for (const name of ["a", "b", "c"]) {
            put(side, `${name}.md`, `# Draft ${name}\n\nBody.\n`);
            const out = yield* exec(side, [`${name}.md`, "--json", "--slug", `page-${name}`]);
            assert.strictEqual(out.code, 0, out.stderr);
          }
          const ids = (stdout: string): ReadonlyArray<unknown> => {
            const parsed = Option.getOrUndefined(decodeJson(stdout));
            assert.isTrue(Array.isArray(parsed), stdout);
            return (parsed as ReadonlyArray<unknown>).map((item) =>
              isRecord(item) ? item["draftId"] : undefined,
            );
          };
          const all = yield* exec(side, ["list", "--json"]);
          assert.strictEqual(all.code, 0, all.stderr);
          assert.lengthOf(ids(all.stdout), 3);
          const second = yield* exec(side, ["list", "--json", "--limit", "2", "--page", "2"]);
          assert.strictEqual(second.code, 0, second.stderr);
          assert.deepStrictEqual(ids(second.stdout), ids(all.stdout).slice(2));
          const first = yield* exec(side, ["list", "--json", "--limit", "2"]);
          assert.deepStrictEqual(ids(first.stdout), ids(all.stdout).slice(0, 2));
          // Past the 200 of a bare list, the command reads on until `hasMore` is false.
          yield* Effect.forEach(
            Array.from({ length: 198 }, (_, index) => index),
            (index) =>
              api(side.server, "/api/uploads", {
                json: { html: `<!doctype html><title>Bulk ${index}</title><p>${index}</p>` },
              }),
            { concurrency: 4 },
          );
          const bare = yield* api(side.server, "/api/drafts");
          assert.strictEqual(bare.body["hasMore"], true);
          const big = yield* exec(side, ["list", "--json"]);
          assert.strictEqual(big.code, 0, big.stderr);
          assert.lengthOf(new Set(ids(big.stdout)), 201);
        }),
      { timeout: 120_000 },
    );
  });
});
