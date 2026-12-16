/* oxlint-disable executor/no-manual-tag-check,executor/no-try-catch-or-throw,executor/no-promise-reject -- test reads tagged lock results directly and catches errors to assert on them */
/**
 * A node starts an agent thread with a token file for it. While a thread id is set, that file is
 * the only key the CLI will use: nothing in the environment or the stored credentials may replace
 * it, and a file or id that cannot be trusted stops the command.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../src/base.ts";
import { run } from "../src/main.ts";
import { lookupApiKey, turnLock, turnTokenPath } from "../src/state.ts";

const makeCtx = (
  home: string,
  env: Record<string, string>,
  sink: { out: string[]; err: string[] } = { out: [], err: [] },
): Ctx => ({
  env,
  home,
  cwd: home,
  out: (text: string) => void sink.out.push(text),
  err: (text: string) => void sink.err.push(text),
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
  chmodSync(join(home, ".pressbed", "turns"), 0o700);
  writeFileSync(file, content, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
};

const lookup = (ctx: Ctx) => Effect.runPromise(Effect.result(lookupApiKey(ctx)));
const lock = (ctx: Ctx) => Effect.runPromise(Effect.result(turnLock(ctx)));

const REAL_IDS = [
  `mcp:launch:${"ab12".repeat(16)}`,
  "mcp:6f1c2c52-6d2b-4a47-9c31-0c2f2f7d9e10",
  "thread:project:6f1c2c52",
  "thread:delegated-task:epic-x%3Aship-v1",
];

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

  it("works for the real T3 thread ids, whose characters are not file name characters", async () => {
    await withHome(async (home) => {
      for (const id of REAL_IDS) {
        seed(home, id, `token-of-${id}`);
        const result = await lookup(
          makeCtx(home, { T3CODE_THREAD_ID: ` ${id}\n`, PRESSBED_API_KEY: "node-key" }),
        );
        assert.strictEqual(result._tag === "Success" ? result.success : "", `token-of-${id}`, id);
      }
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

  it("falls through only for an unset or blank thread id", async () => {
    await withHome(async (home) => {
      seed(home, "thread-4", "not-reachable");
      for (const env of [{}, { T3CODE_THREAD_ID: "" }, { T3CODE_THREAD_ID: "  \n" }]) {
        const result = await lookup(makeCtx(home, { ...env, PRESSBED_API_KEY: "node-key" }));
        assert.strictEqual(result._tag === "Success" ? result.success : "", "node-key");
      }
    });
  });

  it("fails closed on a thread id that cannot be a thread id", async () => {
    await withHome(async (home) => {
      seed(home, "thread-4", "not-reachable");
      for (const id of ["../turns/thread-4", "a/b", "a\\b", ".hidden", "a b", "x".repeat(257)]) {
        const result = await lookup(
          makeCtx(home, { T3CODE_THREAD_ID: id, PRESSBED_API_KEY: "node-key" }),
        );
        assert.strictEqual(result._tag, "Failure", id);
        if (result._tag === "Failure") {
          assert.strictEqual((result.failure as { code?: string }).code, "turn_token_unusable", id);
        }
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
      const ctx = makeCtx(home, {});
      mkdirSync(turnTokenPath(ctx, "dir-thread"), { recursive: true, mode: 0o700 });
      const result = await lookup(
        makeCtx(home, { T3CODE_THREAD_ID: "dir-thread", PRESSBED_API_KEY: "node-key" }),
      );
      assert.strictEqual(result._tag, "Failure");
    });
  });

  it("fails closed on a file that other users can read or write", async () => {
    await withHome(async (home) => {
      for (const mode of [0o644, 0o640, 0o604, 0o660, 0o666]) {
        const file = seed(home, "thread-perm", "secret-token");
        chmodSync(file, mode);
        const result = await lock(makeCtx(home, { T3CODE_THREAD_ID: "thread-perm" }));
        assert.strictEqual(result._tag, "Failure", mode.toString(8));
      }
    });
  });

  it("fails closed on a turns folder that others can enter, or that is a symlink", async () => {
    await withHome(async (home) => {
      seed(home, "thread-dir", "secret-token");
      const folder = join(home, ".pressbed", "turns");
      chmodSync(folder, 0o755);
      assert.strictEqual(
        (await lock(makeCtx(home, { T3CODE_THREAD_ID: "thread-dir" })))._tag,
        "Failure",
      );
      chmodSync(folder, 0o700);
      assert.strictEqual(
        (await lock(makeCtx(home, { T3CODE_THREAD_ID: "thread-dir" })))._tag,
        "Success",
      );
      // The same folder reached through a link is not the node's folder.
      rmSync(join(home, ".pressbed", "turns-real"), { recursive: true, force: true });
      mkdirSync(join(home, ".pressbed", "turns-real"), { mode: 0o700 });
      rmSync(folder, { recursive: true, force: true });
      symlinkSync(join(home, ".pressbed", "turns-real"), folder);
      assert.strictEqual(
        (await lock(makeCtx(home, { T3CODE_THREAD_ID: "thread-dir" })))._tag,
        "Failure",
      );
    });
  });

  it("fails closed on an unreadable file", async () => {
    await withHome(async (home) => {
      const file = seed(home, "thread-6", "secret-token");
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

/** A loopback server that records the bearer of each request. */
const listen = async (): Promise<{ url: string; bearers: string[]; stop: () => Promise<void> }> => {
  const bearers: string[] = [];
  const server = createServer((request: IncomingMessage, response) => {
    bearers.push(String(request.headers["authorization"] ?? ""));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, data: { artifacts: [] } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    bearers,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe("`artifact` and the turn lock", () => {
  it("sends the turn token and never the ambient key", async () => {
    const site = await listen();
    try {
      await withHome(async (home) => {
        const id = REAL_IDS[0] ?? "";
        seed(home, id, "turn-token-only");
        const sink = { out: [] as string[], err: [] as string[] };
        const code = await Effect.runPromise(
          run(
            makeCtx(
              home,
              {
                T3CODE_THREAD_ID: id,
                PRESSBED_BASE_URL: site.url,
                PRESSBED_API_KEY: "unrestricted-key",
                TAILPLAN_API_KEY: "unrestricted-tailplan-key",
              },
              sink,
            ),
            ["artifact", "list", "--json"],
          ),
        );
        assert.isAbove(site.bearers.length, 0, `exit ${code}: ${sink.err.join("")}`);
        for (const bearer of site.bearers) {
          assert.strictEqual(bearer, "Bearer turn-token-only");
        }
      });
    } finally {
      await site.stop();
    }
  });

  it("stops with a nonzero exit, and no request, when the token is unusable", async () => {
    const site = await listen();
    try {
      await withHome(async (home) => {
        const file = seed(home, "thread-bad", "turn-token-only");
        for (const [label, damage] of [
          ["empty", () => writeFileSync(file, "\n", { mode: 0o600 })],
          ["loose", () => chmodSync(file, 0o666)],
        ] as const) {
          writeFileSync(file, "turn-token-only", { mode: 0o600 });
          chmodSync(file, 0o600);
          damage();
          for (const command of [
            ["artifact", "list", "--json"],
            ["publish-public", "some-id"],
            ["export-capsule", "some-id"],
          ]) {
            const sink = { out: [] as string[], err: [] as string[] };
            const code = await Effect.runPromise(
              run(
                makeCtx(
                  home,
                  {
                    T3CODE_THREAD_ID: "thread-bad",
                    PRESSBED_BASE_URL: site.url,
                    PRESSBED_API_KEY: "unrestricted-key",
                  },
                  sink,
                ),
                command,
              ),
            );
            assert.notStrictEqual(code, 0, `${label} ${command[0]}`);
            assert.include(sink.out.join("") + sink.err.join(""), "turn token");
          }
        }
        assert.deepStrictEqual(site.bearers, []);
        // An unusable thread id fails the same way.
        const sink = { out: [] as string[], err: [] as string[] };
        const code = await Effect.runPromise(
          run(
            makeCtx(
              home,
              {
                T3CODE_THREAD_ID: "../escape",
                PRESSBED_BASE_URL: site.url,
                PRESSBED_API_KEY: "unrestricted-key",
              },
              sink,
            ),
            ["artifact", "list", "--json"],
          ),
        );
        assert.notStrictEqual(code, 0);
        assert.deepStrictEqual(site.bearers, []);
      });
    } finally {
      await site.stop();
    }
  });
});
