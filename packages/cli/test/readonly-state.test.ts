/**
 * An upload must work when the local state folder is read-only, as in a sandbox: the publish lock
 * moves to a writable place, and a binding that cannot be saved only warns.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../server/test/support/harness.ts";
import { Cli, cliLayer, exec, put, TOKEN } from "./support/cli.ts";
import type { RunOptions } from "./support/cli.ts";

const TIMEOUT = { timeout: 120_000 };

const bindings = (state: string): ReadonlyArray<string> =>
  readdirSync(join(state, "drafts")).filter((name) => name.endsWith(".json"));

/** A home whose `.pressbed` is made read-only for the scope, then opened again for clean-up. */
const readOnlyHome = (withDrafts: boolean) =>
  Effect.gen(function* () {
    const home = yield* tempDir;
    const state = join(home, ".pressbed");
    mkdirSync(withDrafts ? join(state, "drafts") : state, { recursive: true, mode: 0o700 });
    yield* Effect.addFinalizer(() => Effect.sync(() => chmodSync(state, 0o700)));
    chmodSync(state, 0o500);
    return { home, state };
  });

describe("read-only local state", () => {
  it.layer(cliLayer)((it) => {
    it.effect(
      "saves the binding when only the state root is read-only",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { home, state } = yield* readOnlyHome(true);
          const options = {
            bare: true,
            env: { HOME: home, PRESSBED_BASE_URL: side.base, PRESSBED_API_KEY: TOKEN },
          } satisfies RunOptions;
          put(side, "root.md", "# Root\n\nBody text.\n");
          const first = yield* exec(side, ["root.md", "--json"], options);
          assert.strictEqual(first.code, 0, first.stderr);
          assert.notInclude(first.stderr, "read-only");
          assert.lengthOf(bindings(state), 1);
          const second = yield* exec(side, ["root.md", "--json"], options);
          assert.strictEqual(second.code, 0, second.stderr);
          assert.lengthOf(bindings(state), 1);
        }),
      TIMEOUT,
    );

    it.effect(
      "warns and still succeeds when the whole state folder is read-only",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { home, state } = yield* readOnlyHome(false);
          const scratch = yield* tempDir;
          const options = {
            bare: true,
            env: {
              HOME: home,
              TMPDIR: scratch,
              PRESSBED_BASE_URL: side.base,
              PRESSBED_API_KEY: TOKEN,
            },
          } satisfies RunOptions;
          put(side, "all.md", "# All\n\nBody text.\n");
          const run = yield* exec(side, ["all.md", "--json"], options);
          assert.strictEqual(run.code, 0, run.stderr);
          assert.include(run.stderr, "--draft");
          assert.include(run.stdout, "draftId");
          assert.isFalse(existsSync(join(state, "drafts")));
        }),
      TIMEOUT,
    );
  });
});
