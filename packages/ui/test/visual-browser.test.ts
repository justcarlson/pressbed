import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Schema, Sink, Stdio, Stream } from "effect";
import { richStarterBodies } from "../src/archetype-starters.ts";
import { bundle } from "../src/bundler.ts";
import { execute } from "../src/cli.ts";
import { resolveVisualViewports, verifyVisualHtml } from "../src/visual/index.ts";

const bundledStarter = (): string =>
  bundle(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="pressbed-ui" content="1 pack=press archetype=article">
<title>Starter visual check</title>
</head>
<body>
<main>
${richStarterBodies.article("Starter visual check")}
</main>
</body>
</html>
`,
  )[0];

const overflowPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Overflow fixture</title>
<style>body{margin:0;background:#fff;color:#111}.wide{width:2000px;height:120px;background:#222}</style>
</head>
<body><div class="wide"></div></body>
</html>`;

const runCli = (args: ReadonlyArray<string>, stdin = "") =>
  Effect.gen(function* () {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const capture = (target: Array<string>) =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          target.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        }),
      );
    const testStdio = Stdio.layerTest({
      args: Effect.succeed(args),
      stdin: Stream.make(new TextEncoder().encode(stdin)),
      stdout: () => capture(stdout),
      stderr: () => capture(stderr),
    });
    const code = yield* execute.pipe(Effect.provide(Layer.merge(NodeServices.layer, testStdio)));
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  }).pipe(Effect.orDie);

const decodeVisualJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ok: Schema.Boolean,
      file: Schema.String,
      viewCount: Schema.Finite,
      runtimeMs: Schema.Finite,
      pixel_visibility_score: Schema.Finite,
      layout_alignment_score: Schema.Finite,
      control_craft_score: Schema.Finite,
      overall_score: Schema.Finite,
      defect_count: Schema.Finite,
      defects: Schema.Array(
        Schema.Struct({
          category: Schema.String,
          viewId: Schema.String,
          code: Schema.String,
          detail: Schema.String,
        }),
      ),
      screenshots: Schema.Array(Schema.String),
    }),
  ),
);

describe("visual browser verification", () => {
  it.effect(
    "passes a clean bundled Pressbed starter across desktop, folded-landscape, and mobile in light and dark modes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "pb-visual-" });
          const result = yield* Effect.promise(() =>
            verifyVisualHtml(bundledStarter(), {
              viewports: resolveVisualViewports("desktop,folded-landscape,mobile"),
              themes: ["light", "dark"],
              outDir,
            }),
          );
          assert.strictEqual(result.viewCount, 6);
          assert.strictEqual(result.ok, true);
          assert.deepStrictEqual(result.score.defects, []);
          assert.strictEqual(result.score.defect_count, 0);
          assert.strictEqual(result.score.overall_score, 1);
          assert.strictEqual(result.screenshots.length, 6);
          for (const shot of result.screenshots) {
            assert.isTrue(existsSync(shot));
          }
          assert.isTrue(existsSync(join(outDir, "report.json")));
          const report = readFileSync(join(outDir, "report.json"), "utf8");
          assert.include(report, '"overall_score": 1');
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect(
    "detects horizontal overflow across requested viewports and enforces --strict exit codes via CLI",
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.promise(() =>
          verifyVisualHtml(overflowPage, {
            viewports: resolveVisualViewports("desktop,folded-landscape,mobile"),
            themes: ["light", "dark"],
          }),
        );
        assert.strictEqual(result.viewCount, 6);
        assert.strictEqual(result.ok, false);
        const overflowViews = result.score.defects
          .filter((d) => d.code === "horizontal-overflow")
          .map((d) => d.viewId);
        assert.strictEqual(overflowViews.length, 6);

        const cliStrict = yield* runCli(
          ["visual", "-", "--strict", "--viewports", "mobile", "--themes", "light"],
          overflowPage,
        );
        assert.strictEqual(cliStrict.code, 1);
        assert.include(cliStrict.stdout, "horizontal-overflow");
        assert.include(cliStrict.stdout, "1 views");

        const cliJson = yield* runCli(
          ["visual", "-", "--json", "--viewports", "mobile", "--themes", "light"],
          overflowPage,
        );
        assert.strictEqual(cliJson.code, 0);
        const payload = decodeVisualJson(cliJson.stdout);
        assert.strictEqual(payload.ok, false);
        assert.strictEqual(payload.file, "-");
        assert.strictEqual(payload.viewCount, 1);
        assert.isAbove(payload.defect_count, 0);
      }),
    60_000,
  );

  it.effect(
    "enables mobile emulation so fixed-width viewport overflow is caught on mobile",
    () =>
      Effect.gen(function* () {
        const fixedViewportPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=320">
<title>Fixed mobile viewport overflow</title>
<style>body{margin:0;background:#fff;color:#111}.wide{width:350px;height:40px}</style>
</head>
<body><div class="wide">350px inside 320px mobile viewport</div></body>
</html>`;
        const result = yield* Effect.promise(() =>
          verifyVisualHtml(fixedViewportPage, {
            viewports: resolveVisualViewports("mobile"),
            themes: ["light", "dark"],
          }),
        );
        assert.strictEqual(result.viewCount, 2);
        assert.strictEqual(result.ok, false);
        const overflowViews = result.score.defects
          .filter((d) => d.code === "horizontal-overflow")
          .map((d) => d.viewId);
        assert.deepStrictEqual([...overflowViews].sort(), ["dark__mobile", "light__mobile"]);
      }),
    60_000,
  );
});
