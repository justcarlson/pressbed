/**
 * Black-box smoke test of `pressbed artifact`: the bundled command runs as a real subprocess
 * against a real server, and every check reads the result back through the same command.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { cliLayer, Cli, exec, isRecord, observe } from "./support/cli.ts";
import type { Result } from "./support/cli.ts";

const run = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const side = yield* Cli;
    const [result] = observe(side, yield* exec(side, args));
    return result;
  });

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : {};
const data = (result: Result): Readonly<Record<string, unknown>> =>
  record(record(result.json)["data"]);

describe("cli artifact", () => {
  it.layer(cliLayer, { timeout: 180_000 })("artifact", (it) => {
    it.effect("creates, writes a doc and reads it back", () =>
      Effect.gen(function* () {
        const created = yield* run(["artifact", "create", "--title", "Notes", "--json"]);
        assert.strictEqual(created.code, 0, created.stderr);
        assert.strictEqual(record(created.json)["ok"], true);
        const draftId = record(data(created)["artifact"])["id"];
        assert.strictEqual(typeof draftId, "string", created.stdout);
        const ref = String(draftId);

        const put = yield* run([
          "artifact",
          "doc-put",
          ref,
          "todo/one",
          "--data",
          '{"done":false}',
          "--json",
        ]);
        assert.strictEqual(put.code, 0, put.stderr + put.stdout);

        const got = yield* run(["artifact", "doc-get", ref, "todo/one", "--json"]);
        assert.strictEqual(got.code, 0, got.stderr + got.stdout);
        assert.strictEqual(record(record(data(got)["doc"])["data"])["done"], false, got.stdout);
      }),
    );

    it.effect("reports a missing artifact with exit code 1", () =>
      Effect.gen(function* () {
        const res = yield* run(["artifact", "get", "no-such-artifact"]);
        assert.strictEqual(res.code, 1, res.stdout);
      }),
    );
  });
});
