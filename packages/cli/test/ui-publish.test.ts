/**
 * Tests for `pressbed ui publish`: atomic bundle + strict verify + optional visual + local check +
 * upload + read-back SHA-256 verification against a real loopback Pressbed server.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { api, send, Server, serverLayer, TOKEN } from "../../server/test/support/blackbox.ts";
import { tempDir } from "../../server/test/support/harness.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, isRec, jsonOf } from "../src/base.ts";
import type { Ctx, Rec } from "../src/base.ts";
import { run } from "../src/main.ts";
import { uiPublishMain } from "../src/ui-publish.ts";

const BAR_SPEC = {
  id: "sales",
  title: "Quarterly sales",
  data: [
    { id: "q1", label: "Q1", x: "Q1", y: 12, series: "Actual" },
    { id: "q2", label: "Q2", x: "Q2", y: 18, series: "Actual" },
    { id: "q1p", label: "Q1", x: "Q1", y: 10, series: "Plan" },
    { id: "q2p", label: "Q2", x: "Q2", y: 15, series: "Plan" },
  ],
  marks: [{ type: "bar" }],
};

const validRawPage = (heading = "Quarterly sales"): string =>
  '<!doctype html><html lang="en"><head>' +
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<meta name="pressbed-ui" content="1 pack=grid archetype=decision">' +
  `<title>${heading}</title></head>` +
  `<body><main><h1>${heading}</h1>` +
  `<figure data-slot="viz"><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>` +
  "</main></body></html>";

const externalAssetPage = (): string =>
  '<!doctype html><html lang="en"><head>' +
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<meta name="pressbed-ui" content="1 pack=grid archetype=decision">' +
  "<title>External asset</title></head>" +
  '<body><main><h1>External</h1><img src="https://example.com/a.png" alt="external"></main></body></html>';

interface Capture {
  readonly ctx: Ctx;
  readonly stdout: () => string;
  readonly stderr: () => string;
}

const makeCtx = (home: string, cwd: string, base?: string): Capture => {
  const out: Array<string> = [];
  const err: Array<string> = [];
  const ctx: Ctx = {
    env: {
      HOME: home,
      ...(base === undefined ? {} : { PRESSBED_BASE_URL: base, PRESSBED_API_KEY: TOKEN }),
    },
    home,
    cwd,
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    stdin: async () => "",
    readSecretLine: async () => "",
    warned: new Set(),
  };
  return {
    ctx,
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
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

describe("pressbed ui publish", () => {
  it.layer(serverLayer(), { timeout: 60_000 })("against a real Pressbed server", (it) => {
    it.effect(
      "bundles inline chart, passes strict verify/check, uploads, verifies read-back SHA-256, and writes --out",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const home = yield* tempDir;
          const work = yield* tempDir;
          const base = `http://127.0.0.1:${server.port}`;
          const file = join(work, "plan.html");
          const outFile = join(work, "plan.bundled.html");
          writeFileSync(file, validRawPage("Atomic plan"));

          const cap = makeCtx(home, work, base);
          const code = yield* run(cap.ctx, [
            "ui",
            "publish",
            file,
            "--new",
            "--tag",
            "plans",
            "--out",
            outFile,
            "--json",
          ]);
          assert.strictEqual(code, EXIT_OK, `${cap.stdout()}\n${cap.stderr()}`);
          const payload = parseJsonRec(cap.stdout());
          assert.strictEqual(payload["ok"], true);
          assert.strictEqual(payload["verified"], true);
          assert.strictEqual(payload["versionNumber"], 1);
          assert.isString(payload["draftId"]);
          assert.isString(payload["publicUrl"]);
          assert.isString(payload["shareUrl"]);
          assert.isString(payload["fileSha256"]);
          assert.isAbove(Number(payload["uiCssBytes"]), 0);
          assert.isAbove(Number(payload["slotCount"]), 0);
          assert.deepStrictEqual(payload["warnings"], []);

          const bundledDisk = readFileSync(outFile, "utf8");
          assert.include(bundledDisk, "<svg ");
          assert.include(bundledDisk, 'id="tp-ui"');

          const draftId = String(payload["draftId"]);
          const content = yield* send(server, `/d/${draftId}/v/1/content`);
          assert.strictEqual(content.status, 200);
          assert.include(content.text, "<svg ");
          assert.include(content.text, 'id="tp-ui"');
          assert.strictEqual(sha256Hex(content.bytes), payload["fileSha256"]);

          const detail = yield* api(server, `/api/drafts/${draftId}`);
          assert.strictEqual(detail.status, 200);
          assert.include(detail.body["draft"]["tags"] as ReadonlyArray<string>, "plans");
        }),
    );

    it.effect("updates an existing draft in place with --draft ID", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const home = yield* tempDir;
        const work = yield* tempDir;
        const base = `http://127.0.0.1:${server.port}`;
        const file = join(work, "update.html");
        writeFileSync(file, validRawPage("Version one"));

        const first = makeCtx(home, work, base);
        assert.strictEqual(
          yield* run(first.ctx, ["ui", "publish", file, "--new", "--json"]),
          EXIT_OK,
          first.stderr(),
        );
        const firstJson = parseJsonRec(first.stdout());
        const draftId = String(firstJson["draftId"]);
        assert.strictEqual(firstJson["versionNumber"], 1);

        writeFileSync(file, validRawPage("Version two"));
        const second = makeCtx(home, work, base);
        const code = yield* run(second.ctx, ["ui", "publish", file, "--draft", draftId, "--json"]);
        assert.strictEqual(code, EXIT_OK, `${second.stdout()}\n${second.stderr()}`);
        const secondJson = parseJsonRec(second.stdout());
        assert.strictEqual(secondJson["draftId"], draftId);
        assert.strictEqual(secondJson["versionNumber"], 2);
        assert.strictEqual(secondJson["verified"], true);

        const content = yield* send(server, `/d/${draftId}/v/2/content`);
        assert.strictEqual(content.status, 200);
        assert.include(content.text, "Version two");
        assert.strictEqual(sha256Hex(content.bytes), secondJson["fileSha256"]);
      }),
    );

    it.effect("prints text summary on success when --json is omitted", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const home = yield* tempDir;
        const work = yield* tempDir;
        const base = `http://127.0.0.1:${server.port}`;
        const file = join(work, "text.html");
        writeFileSync(file, validRawPage("Text summary"));

        const cap = makeCtx(home, work, base);
        const code = yield* run(cap.ctx, ["ui", "publish", file, "--new"]);
        assert.strictEqual(code, EXIT_OK, cap.stderr());
        assert.include(cap.stdout(), "URL:");
        assert.include(cap.stdout(), "Draft ID:");
        assert.include(cap.stdout(), "Version:");
        assert.include(cap.stdout(), "UI CSS:");
        assert.include(cap.stdout(), "slots");
      }),
    );

    it.effect("passes --visual when the injected hook succeeds and includes summary", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const home = yield* tempDir;
        const work = yield* tempDir;
        const base = `http://127.0.0.1:${server.port}`;
        const file = join(work, "visual-ok.html");
        writeFileSync(file, validRawPage("Visual ok"));

        const seen: Array<{
          readonly viewports?: ReadonlyArray<string> | undefined;
          readonly themes?: ReadonlyArray<string> | undefined;
        }> = [];
        const cap = makeCtx(home, work, base);
        const code = yield* uiPublishMain(
          cap.ctx,
          [
            file,
            "--new",
            "--visual",
            "--visual-viewports",
            "1440x900,390x844",
            "--visual-themes",
            "light,dark",
            "--json",
          ],
          {
            runVisual: async (input) => {
              seen.push({ viewports: input.viewports, themes: input.themes });
              return { ok: true, defectCount: 0, summary: { checked: 4, defectCount: 0 } };
            },
          },
        );
        assert.strictEqual(code, EXIT_OK, `${cap.stdout()}\n${cap.stderr()}`);
        assert.deepStrictEqual(seen, [
          { viewports: ["1440x900", "390x844"], themes: ["light", "dark"] },
        ]);
        const payload = parseJsonRec(cap.stdout());
        assert.strictEqual(payload["ok"], true);
        assert.deepStrictEqual(payload["visual"], { checked: 4, defectCount: 0 });
      }),
    );
  });

  it.effect("aborts before hitting the server when strict verify fails", () =>
    withCountingServer((url, hits) =>
      Effect.gen(function* () {
        const home = yield* tempDir;
        const work = yield* tempDir;
        const file = join(work, "bad.html");
        const outFile = join(work, "should-not-exist.html");
        writeFileSync(file, externalAssetPage());

        const cap = makeCtx(home, work, url);
        const code = yield* run(cap.ctx, [
          "ui",
          "publish",
          file,
          "--new",
          "--out",
          outFile,
          "--json",
        ]);
        assert.strictEqual(code, EXIT_FAILED);
        assert.strictEqual(hits(), 0);
        assert.isFalse(existsSync(outFile));

        const payload = parseJsonRec(cap.stdout());
        assert.strictEqual(payload["ok"], false);
        assert.strictEqual(payload["stage"], "verify");
        assert.isAbove((payload["errors"] as ReadonlyArray<unknown>).length, 0);
        assert.isNumber(payload["slotCount"]);
        assert.isNumber(payload["uiCssBytes"]);
      }),
    ),
  );

  it.effect(
    "aborts before hitting the server when --visual reports defects or missing browser",
    () =>
      withCountingServer((url, hits) =>
        Effect.gen(function* () {
          const home = yield* tempDir;
          const work = yield* tempDir;
          const file = join(work, "visual-fail.html");
          writeFileSync(file, validRawPage("Visual fail"));

          const defectCap = makeCtx(home, work, url);
          const defectCode = yield* uiPublishMain(
            defectCap.ctx,
            [file, "--new", "--visual", "--json"],
            {
              runVisual: async () => ({
                ok: false,
                defectCount: 1,
                defects: [{ code: "overflow-x", message: "Horizontal overflow at 390px" }],
              }),
            },
          );
          assert.strictEqual(defectCode, EXIT_FAILED);
          assert.strictEqual(hits(), 0);
          const defectJson = parseJsonRec(defectCap.stdout());
          assert.strictEqual(defectJson["ok"], false);
          assert.strictEqual(defectJson["stage"], "visual");
          assert.strictEqual(defectJson["defectCount"], 1);

          const browserCap = makeCtx(home, work, url);
          const browserCode = yield* uiPublishMain(
            browserCap.ctx,
            [file, "--new", "--visual", "--json"],
            {
              runVisual: async () => ({
                ok: false,
                browserUnavailable: true,
                error: "Chromium executable not found",
              }),
            },
          );
          assert.strictEqual(browserCode, EXIT_USAGE);
          assert.strictEqual(hits(), 0);
          const browserJson = parseJsonRec(browserCap.stdout());
          assert.strictEqual(browserJson["ok"], false);
          assert.strictEqual(browserJson["stage"], "visual");
          assert.strictEqual(browserJson["browserUnavailable"], true);
        }),
      ),
  );

  it.effect("rejects conflicting draft/new/slug flags and non-HTML files before upload", () =>
    withCountingServer((url, hits) =>
      Effect.gen(function* () {
        const home = yield* tempDir;
        const work = yield* tempDir;
        const htmlFile = join(work, "page.html");
        const mdFile = join(work, "note.md");
        writeFileSync(htmlFile, validRawPage());
        writeFileSync(mdFile, "# Note\n");

        const conflict = makeCtx(home, work, url);
        assert.strictEqual(
          yield* run(conflict.ctx, ["ui", "publish", htmlFile, "--new", "--draft", "abc123def456"]),
          EXIT_USAGE,
        );
        const slugConflict = makeCtx(home, work, url);
        assert.strictEqual(
          yield* run(slugConflict.ctx, ["ui", "publish", htmlFile, "--new", "--slug", "my-slug"]),
          EXIT_USAGE,
        );
        const wrongExt = makeCtx(home, work, url);
        assert.strictEqual(
          yield* run(wrongExt.ctx, ["ui", "publish", mdFile, "--new"]),
          EXIT_USAGE,
        );
        const unsupportedTarget = makeCtx(home, work, url);
        assert.strictEqual(
          yield* run(unsupportedTarget.ctx, [
            "ui",
            "publish",
            htmlFile,
            "--target",
            "t3-embed",
            "--new",
          ]),
          EXIT_USAGE,
        );
        assert.strictEqual(hits(), 0);
      }),
    ),
  );
});
