/**
 * Real-Chromium browser tests for `pressbed ui publish --visual`: exercises the real
 * `defaultRunVisual` path (no injected mocks) across clean upload, overflow abort, and missing
 * Chromium exit-2 handling against a real loopback Pressbed server.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { send, Server, serverLayer, TOKEN } from "../../server/test/support/blackbox.ts";
import { tempDir } from "../../server/test/support/harness.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, isRec, jsonOf } from "../src/base.ts";
import type { Ctx, Rec } from "../src/base.ts";
import { run } from "../src/main.ts";

const CLEAN_PAGE =
  '<!doctype html><html lang="en"><head>' +
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<meta name="pressbed-ui" content="1 pack=grid archetype=decision">' +
  "<title>Visual publish clean</title></head>" +
  "<body><main><h1>Visual publish clean</h1><p>Fits cleanly across desktop and phone.</p></main></body></html>";

const OVERFLOW_PAGE =
  '<!doctype html><html lang="en"><head>' +
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<meta name="pressbed-ui" content="1 pack=grid archetype=decision">' +
  "<title>Visual publish overflow</title>" +
  "<style>.wide{width:2000px;height:40px}</style></head>" +
  '<body><main><h1>Overflow</h1><div class="wide">Too wide</div></main></body></html>';

interface Capture {
  readonly ctx: Ctx;
  readonly stdout: () => string;
  readonly stderr: () => string;
}

const makeCtx = (home: string, cwd: string, base: string): Capture => {
  const out: Array<string> = [];
  const err: Array<string> = [];
  const ctx: Ctx = {
    env: { HOME: home, PRESSBED_BASE_URL: base, PRESSBED_API_KEY: TOKEN },
    home,
    cwd,
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    stdin: async () => "",
    readSecretLine: async () => "",
    warned: new Set(),
  };
  return { ctx, stdout: () => out.join(""), stderr: () => err.join("") };
};

const parseJsonRec = (text: string): Rec => {
  const parsed = jsonOf(text);
  assert.isTrue(isRec(parsed), `Expected JSON object, got: ${text}`);
  return isRec(parsed) ? parsed : {};
};

const sha256Hex = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

const withCountingServer = <A, E, R>(
  body: (url: string, count: () => number) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.callback<{
      readonly server: ReturnType<typeof createServer>;
      readonly url: string;
      hits: number;
    }>((resume) => {
      const state = { server: createServer(), url: "", hits: 0 };
      state.server.on("request", (_req, res) => {
        state.hits += 1;
        res.statusCode = 500;
        res.end("should not be reached");
      });
      state.server.listen(0, "127.0.0.1", () => {
        const addr = state.server.address() as AddressInfo;
        state.url = `http://127.0.0.1:${addr.port}`;
        resume(Effect.succeed(state));
      });
    }),
    (state) => body(state.url, () => state.hits),
    (state) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            state.server.close(() => resolve());
          }),
      ),
  );

describe("pressbed ui publish --visual (real Chromium)", () => {
  it.layer(serverLayer(), { timeout: 60_000 })("against a real Pressbed server", (it) => {
    it.effect(
      "runs real Chromium visual checks, publishes on pass, and verifies read-back SHA-256",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const home = yield* tempDir;
          const work = yield* tempDir;
          const base = `http://127.0.0.1:${server.port}`;
          const file = join(work, "clean.html");
          writeFileSync(file, CLEAN_PAGE);

          const cap = makeCtx(home, work, base);
          const code = yield* run(cap.ctx, [
            "ui",
            "publish",
            file,
            "--new",
            "--visual",
            "--visual-viewports",
            "desktop,mobile",
            "--visual-themes",
            "light,dark",
            "--json",
          ]);
          assert.strictEqual(code, EXIT_OK, `${cap.stdout()}\n${cap.stderr()}`);
          const payload = parseJsonRec(cap.stdout());
          assert.strictEqual(payload["ok"], true);
          assert.strictEqual(payload["verified"], true);
          const visual = payload["visual"] as Rec;
          assert.strictEqual(visual["ok"], true);
          assert.strictEqual(visual["viewCount"], 4);
          assert.strictEqual(visual["defectCount"], 0);
          assert.strictEqual(visual["overall_score"], 1);

          const draftId = String(payload["draftId"]);
          const content = yield* send(server, `/d/${draftId}/v/1/content`);
          assert.strictEqual(content.status, 200);
          assert.strictEqual(sha256Hex(content.bytes), payload["fileSha256"]);
        }),
      60_000,
    );
  });

  it.effect(
    "aborts before upload on real Chromium overflow and on missing Chromium executable",
    () =>
      withCountingServer((url, hits) =>
        Effect.gen(function* () {
          const home = yield* tempDir;
          const work = yield* tempDir;
          const overflowFile = join(work, "overflow.html");
          writeFileSync(overflowFile, OVERFLOW_PAGE);

          const overflowCap = makeCtx(home, work, url);
          const overflowCode = yield* run(overflowCap.ctx, [
            "ui",
            "publish",
            overflowFile,
            "--new",
            "--visual",
            "--visual-viewports",
            "mobile",
            "--visual-themes",
            "light",
            "--json",
          ]);
          assert.strictEqual(overflowCode, EXIT_FAILED);
          assert.strictEqual(hits(), 0);
          const overflowJson = parseJsonRec(overflowCap.stdout());
          assert.strictEqual(overflowJson["ok"], false);
          assert.strictEqual(overflowJson["stage"], "visual");
          assert.isAbove(Number(overflowJson["defectCount"]), 0);

          const cleanFile = join(work, "clean.html");
          writeFileSync(cleanFile, CLEAN_PAGE);
          const prevChromium = process.env["PRESSBED_CHROMIUM"];
          process.env["PRESSBED_CHROMIUM"] = "/nonexistent/pressbed-missing-chromium";
          const missingCap = makeCtx(home, work, url);
          const missingCode = yield* run(missingCap.ctx, [
            "ui",
            "publish",
            cleanFile,
            "--new",
            "--visual",
            "--visual-viewports",
            "mobile",
            "--visual-themes",
            "light",
            "--json",
          ]).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (prevChromium === undefined) delete process.env["PRESSBED_CHROMIUM"];
                else process.env["PRESSBED_CHROMIUM"] = prevChromium;
              }),
            ),
          );
          assert.strictEqual(missingCode, EXIT_USAGE);
          assert.strictEqual(hits(), 0);
          const missingJson = parseJsonRec(missingCap.stdout());
          assert.strictEqual(missingJson["ok"], false);
          assert.strictEqual(missingJson["stage"], "visual");
          assert.strictEqual(missingJson["browserUnavailable"], true);
        }),
      ),
    60_000,
  );
});
