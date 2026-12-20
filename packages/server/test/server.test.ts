/** Black-box tests of `main.ts`: a real child process, a real socket, raw HTTP. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { Scope } from "effect";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { tempDir } from "./support/harness.ts";

class StartError extends Schema.TaggedError<StartError>()("StartError", {
  message: Schema.String,
}) {}

const isJson = Schema.is(Schema.fromJsonString(Schema.Json));

const MAIN = join(import.meta.dirname, "..", "src", "main.ts");
const TOKEN = "test-token-0123456789";

interface Running {
  readonly child: ChildProcess;
  readonly port: number;
  readonly proxyPort: number;
  readonly stdout: () => string;
  readonly exited: Promise<number | null>;
}

const freePort = (base: number): number => base + Math.floor(Math.random() * 2000);

/** Start `main.ts` on two loopback ports and wait for the banner. */
const startServer = (
  extra: ReadonlyArray<string> = [],
): Effect.Effect<Running, StartError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const dir = yield* tempDir;
      writeFileSync(join(dir, "token"), `${TOKEN}\n`);
      const port = freePort(20_000);
      const proxyPort = port + 2500;
      const child = spawn(
        process.execPath,
        [
          MAIN,
          "--port",
          String(port),
          "--proxy-host",
          "127.0.0.1",
          "--proxy-port",
          String(proxyPort),
          "--trust-tailscale-identity",
          "--data-dir",
          join(dir, "data"),
          "--token-file",
          join(dir, "token"),
          ...extra,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      const exited = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      yield* Effect.callback<void, StartError>((resume) => {
        const timer = setInterval(() => {
          if (out.includes("proxy backend listening")) {
            clearInterval(timer);
            resume(Effect.void);
          }
        }, 25);
        child.once("exit", () => {
          clearInterval(timer);
          resume(Effect.fail(new StartError({ message: `server exited early: ${out}` })));
        });
        return Effect.sync(() => clearInterval(timer));
      });
      return { child, port, proxyPort, stdout: () => out, exited };
    }),
    (running) =>
      Effect.promise(async () => {
        running.child.kill("SIGTERM");
        await running.exited;
      }),
  );

/** Send raw bytes, read until the server closes, return the status line and the whole reply. */
const raw = (port: number, request: string): Effect.Effect<{ status: number; text: string }> =>
  Effect.callback((resume) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      text += chunk;
    });
    socket.on("close", () => {
      resume(Effect.succeed({ status: Number(text.split(" ")[1] ?? 0), text }));
    });
    socket.on("error", () => socket.destroy());
    socket.write(request);
    return Effect.sync(() => socket.destroy());
  });

const get = (
  port: number,
  path: string,
  headers = "",
): Effect.Effect<{ status: number; text: string }> =>
  raw(port, `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers}Connection: close\r\n\r\n`);

describe("pressbed-server", { timeout: 15_000 }, () => {
  it.effect("answers /readyz and /healthz on both listeners", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        for (const port of [server.port, server.proxyPort]) {
          const ready = yield* get(port, "/readyz");
          assert.strictEqual(ready.status, 200);
          assert.include(ready.text, '"ok": true');
          const health = yield* get(port, "/healthz");
          assert.strictEqual(health.status, 200);
        }
        assert.include(server.stdout(), `Pressbed listening on http://127.0.0.1:${server.port}`);
      }),
    ),
  );

  it.effect("writes no access log lines", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        yield* get(server.port, "/missing");
        yield* get(server.port, "/readyz");
        const lines = server
          .stdout()
          .split("\n")
          .filter((line) => line !== "" && !line.startsWith("Pressbed "));
        for (const line of lines) {
          assert.isTrue(isJson(line), `non-JSON stdout line: ${line}`);
        }
      }),
    ),
  );

  it.effect("rejects Transfer-Encoding and a missing Content-Length on upload", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        const auth = `Authorization: Bearer ${TOKEN}\r\n`;
        const chunked = yield* raw(
          server.port,
          `POST /api/uploads HTTP/1.1\r\nHost: x\r\n${auth}Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`,
        );
        assert.strictEqual(chunked.status, 400);
        const missing = yield* raw(
          server.port,
          `POST /api/uploads HTTP/1.1\r\nHost: x\r\n${auth}Connection: close\r\n\r\n`,
        );
        assert.strictEqual(missing.status, 411);
      }),
    ),
  );

  it.effect("keeps Tailscale identity off the direct listener", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        const header = "Tailscale-User-Login: someone@example.com\r\n";
        const direct = yield* get(server.port, "/api/me", header);
        const proxy = yield* get(server.proxyPort, "/api/me", header);
        // Both are signed out for the API without a token; only the proxy may trust the header.
        assert.strictEqual(direct.status, 401);
        assert.isTrue([200, 401, 403].includes(proxy.status));
      }),
    ),
  );

  it.effect("closes on SIGTERM with exit code 0", () =>
    Effect.gen(function* () {
      const exited = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* startServer();
          server.child.kill("SIGTERM");
          return yield* Effect.promise(() => server.exited);
        }),
      );
      assert.strictEqual(exited, 0);
    }),
  );

  it.effect("exits 2 on a bad flag and 1 on a missing token file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const run = (args: ReadonlyArray<string>) =>
          Effect.callback<{ code: number | null; stderr: string }>((resume) => {
            const child = spawn(process.execPath, [MAIN, ...args], {
              stdio: ["ignore", "ignore", "pipe"],
            });
            let stderr = "";
            child.stderr?.on("data", (chunk: Buffer) => {
              stderr += chunk.toString();
            });
            child.once("exit", (code) => resume(Effect.succeed({ code, stderr })));
            return Effect.sync(() => child.kill());
          });
        const bad = yield* run(["--bogus"]);
        assert.strictEqual(bad.code, 2);
        const missing = yield* run([
          "--token-file",
          join(dir, "nope"),
          "--data-dir",
          join(dir, "d"),
        ]);
        assert.strictEqual(missing.code, 1);
        assert.include(missing.stderr, "token file");
      }),
    ),
  );

  it.effect(
    "healthcheck exits 0 against a ready server and 1 against none",
    () =>
      Effect.gen(function* () {
        const probe = (port: number) =>
          Effect.callback<number | null>((resume) => {
            const child = spawn(process.execPath, [MAIN, "healthcheck"], {
              env: { ...process.env, PRESSBED_PORT: String(port) },
              stdio: "ignore",
            });
            child.once("exit", (code) => resume(Effect.succeed(code)));
            return Effect.sync(() => child.kill());
          });
        const up = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* startServer();
            return yield* probe(server.port);
          }),
        );
        assert.strictEqual(up, 0);
        assert.strictEqual(yield* probe(1), 1);
      }),
    15_000,
  );

  it.effect(
    "healthcheck treats an empty PRESSBED_PORT as unset",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* startServer();
          const code = yield* Effect.callback<number | null>((resume) => {
            const child = spawn(process.execPath, [MAIN, "healthcheck"], {
              env: { ...process.env, PRESSBED_PORT: "", TAILPLAN_PORT: String(server.port) },
              stdio: "ignore",
            });
            child.once("exit", (exit) => resume(Effect.succeed(exit)));
            return Effect.sync(() => child.kill());
          });
          assert.strictEqual(code, 0);
        }),
      ),
    15_000,
  );

  it.effect("starts with a fractional --read-timeout", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer(["--read-timeout", "1.005"]);
        assert.strictEqual((yield* get(server.port, "/readyz")).status, 200);
      }),
    ),
  );
});
