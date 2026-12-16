/* oxlint-disable executor/no-manual-tag-check,executor/no-try-catch-or-throw -- test reads tagged lock results directly and catches errors to assert on them */
/**
 * A node starts an agent thread with a token file for it. While that file exists it is the only
 * key the CLI will use: nothing in the environment or the stored credentials may replace it.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../src/base.ts";
import { lookupApiKey, turnTokenPath } from "../src/state.ts";

const makeCtx = (home: string, env: Record<string, string>): Ctx => ({
  env,
  home,
  cwd: home,
  out: () => undefined,
  err: () => undefined,
  stdin: async () => "",
  readSecretLine: async () => "",
  warned: new Set(),
});

const withHome = async (body: (home: string) => Promise<void>): Promise<void> => {
  const home = mkdtempSync(join(tmpdir(), "pressbed-turn-lock-"));
  try {
    await body(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const seed = (home: string, thread: string, content: string): string => {
  const ctx = makeCtx(home, {});
  const file = turnTokenPath(ctx, thread);
  mkdirSync(join(home, ".pressbed", "turns"), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { mode: 0o600 });
  return file;
};

const lookup = (ctx: Ctx) => Effect.runPromise(Effect.result(lookupApiKey(ctx)));

describe("per-thread turn lock", () => {
  it("returns the turn token ahead of an environment key", async () => {
    await withHome(async (home) => {
      seed(home, "thread-1", "turn-token-value\n");
      const result = await lookup(
        makeCtx(home, { T3CODE_THREAD_ID: "thread-1", PRESSBED_API_KEY: "node-key" }),
      );
      assert.deepStrictEqual(result._tag, "Success");
      if (result._tag === "Success") assert.strictEqual(result.success, "turn-token-value");
    });
  });

  it("ignores a stored credential while the lock holds", async () => {
    await withHome(async (home) => {
      mkdirSync(join(home, ".pressbed"), { recursive: true });
      writeFileSync(
        join(home, ".pressbed", "credentials.json"),
        JSON.stringify({
          defaultBaseUrl: "https://pressbed.example",
          origins: { "https://pressbed.example": { apiKey: "stored-key" } },
        }),
      );
      seed(home, "thread-2", "turn-token-two");
      const result = await lookup(makeCtx(home, { T3CODE_THREAD_ID: "thread-2" }));
      assert.strictEqual(result._tag === "Success" ? result.success : "", "turn-token-two");
    });
  });

  it("falls through when no file exists for this thread", async () => {
    await withHome(async (home) => {
      seed(home, "other-thread", "not-mine");
      const result = await lookup(
        makeCtx(home, { T3CODE_THREAD_ID: "thread-3", PRESSBED_API_KEY: "node-key" }),
      );
      assert.strictEqual(result._tag === "Success" ? result.success : "", "node-key");
    });
  });

  it("falls through when the thread id cannot name a file", async () => {
    await withHome(async (home) => {
      seed(home, "thread-4", "not-reachable");
      for (const id of ["", "../turns/thread-4", "a/b", "mcp:abc", ".hidden"]) {
        const result = await lookup(
          makeCtx(home, { T3CODE_THREAD_ID: id, PRESSBED_API_KEY: "node-key" }),
        );
        assert.strictEqual(result._tag === "Success" ? result.success : "", "node-key", id);
      }
    });
  });

  it("fails closed on an empty file", async () => {
    await withHome(async (home) => {
      seed(home, "thread-5", "  \n");
      const result = await lookup(
        makeCtx(home, { T3CODE_THREAD_ID: "thread-5", PRESSBED_API_KEY: "node-key" }),
      );
      assert.strictEqual(result._tag, "Failure");
    });
  });

  it("fails closed on a symlink, even one that points at a real token", async () => {
    await withHome(async (home) => {
      const real = seed(home, "real", "real-token");
      symlinkSync(real, turnTokenPath(makeCtx(home, {}), "linked"));
      const result = await lookup(
        makeCtx(home, { T3CODE_THREAD_ID: "linked", PRESSBED_API_KEY: "node-key" }),
      );
      assert.strictEqual(result._tag, "Failure");
    });
  });

  it("fails closed when the token path is a directory", async () => {
    await withHome(async (home) => {
      mkdirSync(join(home, ".pressbed", "turns", "dir-thread.token"), { recursive: true });
      const result = await lookup(
        makeCtx(home, { T3CODE_THREAD_ID: "dir-thread", PRESSBED_API_KEY: "node-key" }),
      );
      assert.strictEqual(result._tag, "Failure");
    });
  });

  it("fails closed on an unreadable file", async () => {
    await withHome(async (home) => {
      const file = seed(home, "thread-6", "secret-token");
      const { chmodSync } = await import("node:fs");
      chmodSync(file, 0o000);
      const result = await lookup(
        makeCtx(home, { T3CODE_THREAD_ID: "thread-6", PRESSBED_API_KEY: "node-key" }),
      );
      // A process that may read any file (root) cannot show this case.
      if (process.getuid?.() === 0) return;
      assert.strictEqual(result._tag, "Failure");
    });
  });
});
