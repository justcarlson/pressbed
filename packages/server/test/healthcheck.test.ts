/** `pressbed-server healthcheck`: the probe a container HEALTHCHECK runs. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Scope } from "effect";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { healthcheck } from "../src/cli.ts";
import { PREBUILT_BUNDLE_ENV, dashboardBundle } from "../src/dashboard/bundle.ts";
import { tempDir } from "./support/harness.ts";

const MAIN = join(import.meta.dirname, "..", "src", "main.ts");

/** A loopback server that answers every request with `status`. It records the paths it saw. */
const stub = (
  status: number,
): Effect.Effect<{ readonly port: number; readonly paths: Array<string> }, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<{ server: Server; port: number; paths: Array<string> }>((resume) => {
      const paths: Array<string> = [];
      const server = createServer((request, response) => {
        paths.push(`${request.method ?? ""} ${request.url ?? ""}`);
        response.writeHead(status).end("x");
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resume(
          Effect.succeed({
            server,
            port: typeof address === "object" && address !== null ? address.port : 0,
            paths,
          }),
        );
      });
    }),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }),
  ).pipe(Effect.map(({ port, paths }) => ({ port, paths })));

/** A port nothing listens on: bind, read the port, close. */
const deadPort: Effect.Effect<number> = Effect.callback<number>((resume) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => resume(Effect.succeed(port)));
  });
});

const runCli = (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
): Effect.Effect<{ code: number | null; stderr: string; stdout: string }> =>
  Effect.callback((resume) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: { PATH: process.env["PATH"] ?? "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.once("exit", (code) => resume(Effect.succeed({ code, stderr, stdout })));
    return Effect.sync(() => child.kill());
  });

describe("healthcheck", { timeout: 30_000 }, () => {
  it.effect("exits 0 on a 200 from /readyz", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* stub(200);
        const code = yield* healthcheck({ PRESSBED_PORT: String(server.port) });
        assert.strictEqual(code, 0);
        assert.deepStrictEqual(server.paths, ["GET /readyz"]);
      }),
    ),
  );

  it.effect("exits 1 on any other status", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const status of [204, 404, 500, 503]) {
          const server = yield* stub(status);
          assert.strictEqual(yield* healthcheck({ PRESSBED_PORT: String(server.port) }), 1);
        }
      }),
    ),
  );

  it.effect("exits 1 when nothing listens", () =>
    Effect.gen(function* () {
      const port = yield* deadPort;
      assert.strictEqual(yield* healthcheck({ PRESSBED_PORT: String(port) }), 1);
    }),
  );

  it.effect("reads PRESSBED_PORT, then TAILPLAN_PORT, and treats an empty one as unset", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* stub(200);
        const dead = yield* deadPort;
        const port = String(server.port);
        assert.strictEqual(yield* healthcheck({ TAILPLAN_PORT: port }), 0);
        assert.strictEqual(yield* healthcheck({ PRESSBED_PORT: port, TAILPLAN_PORT: "" }), 0);
        assert.strictEqual(yield* healthcheck({ PRESSBED_PORT: "", TAILPLAN_PORT: port }), 0);
        assert.strictEqual(yield* healthcheck({ PRESSBED_PORT: port, TAILPLAN_PORT: port }), 0);
        // The port is the setting that counts: a dead port in the one name fails the probe.
        assert.strictEqual(yield* healthcheck({ PRESSBED_PORT: String(dead) }), 1);
        assert.strictEqual(yield* healthcheck({ TAILPLAN_PORT: String(dead) }), 1);
      }),
    ),
  );

  it.effect("exits 1 on bad ports without a request", () =>
    Effect.gen(function* () {
      for (const bad of ["0", "65536", "-1", "abc", "9127x", "1.5"]) {
        assert.strictEqual(yield* healthcheck({ PRESSBED_PORT: bad }), 1, bad);
      }
    }),
  );

  it.effect("exits 1 and names both variables when PRESSBED_PORT and TAILPLAN_PORT differ", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* stub(200);
        const result = yield* runCli(["healthcheck"], {
          PRESSBED_PORT: String(server.port),
          TAILPLAN_PORT: String(server.port + 1),
        });
        assert.strictEqual(result.code, 1);
        assert.include(result.stderr, "PRESSBED_PORT");
        assert.include(result.stderr, "TAILPLAN_PORT");
        assert.deepStrictEqual(server.paths, []);
      }),
    ),
  );

  it.effect("the command line exits 0 healthy and 1 unreachable, with no output", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* stub(200);
        const dead = yield* deadPort;
        const up = yield* runCli(["healthcheck"], { TAILPLAN_PORT: String(server.port) });
        assert.deepStrictEqual([up.code, up.stdout, up.stderr], [0, "", ""]);
        const down = yield* runCli(["healthcheck"], { PRESSBED_PORT: String(dead) });
        assert.strictEqual(down.code, 1);
      }),
    ),
  );

  it.effect("--help exits 0 and lists the flags", () =>
    Effect.gen(function* () {
      const result = yield* runCli(["--help"], {});
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, "usage: pressbed-server");
      assert.include(result.stdout, "--token-file");
      assert.include(result.stdout, "--trust-tailscale-identity");
    }),
  );
});

describe("prebuilt dashboard bundle", () => {
  it.effect("reads the file named by PRESSBED_DASHBOARD_BUNDLE, not esbuild", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const file = join(dir, "dashboard.js");
        writeFileSync(file, "/* prebuilt */");
        const bytes = dashboardBundle({ [PREBUILT_BUNDLE_ENV]: file });
        assert.strictEqual(new TextDecoder().decode(bytes), "/* prebuilt */");
      }),
    ),
  );

  it.effect(
    "does not reuse an earlier bundle for a different file, and a missing file is an error",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* tempDir;
          const first = join(dir, "first.js");
          const second = join(dir, "second.js");
          writeFileSync(first, "/* first */");
          writeFileSync(second, "/* second */");
          dashboardBundle({ [PREBUILT_BUNDLE_ENV]: first });
          const bytes = dashboardBundle({ [PREBUILT_BUNDLE_ENV]: second });
          assert.strictEqual(new TextDecoder().decode(bytes), "/* second */");
          assert.throws(() => dashboardBundle({ [PREBUILT_BUNDLE_ENV]: join(dir, "missing.js") }));
        }),
      ),
  );
});
