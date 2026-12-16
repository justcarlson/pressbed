/** Runs the `pressbed-ui` command through a test `Stdio` and checks output and exit codes. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Schema, Sink, Stdio, Stream } from "effect";
import { NodeServices } from "@effect/platform-node";
import { join } from "node:path";
import { bundle } from "../src/bundler.ts";
import * as T from "../src/color/tokens.ts";
import { execute } from "../src/cli.ts";
import { catalog } from "../src/registry.ts";

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const run = (args: ReadonlyArray<string>, stdin = ""): Effect.Effect<Run> =>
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
    const code = yield* execute.pipe(Effect.provide(testStdio), Effect.provide(NodeServices.layer));
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  }).pipe(Effect.orDie);

const head =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">';
const page = (extra: string, body: string) =>
  `${head}${extra}<title>x</title></head><body><main>${body}</main></body></html>`;
const optIn = '<meta name="tailplan-ui" content="1">';
const clean = page(optIn, '<div data-slot="stat-strip"><div data-slot="stat"></div></div>');
const unsafe = page(optIn, "<script>x</script>");

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeBundle = Schema.decodeUnknownSync(
  Schema.Struct({ html: Schema.String, inputBytes: Schema.Finite }),
);
const decodeCheck = Schema.decodeUnknownSync(
  Schema.Struct({ ok: Schema.Boolean, file: Schema.String }),
);
const decodeCount = Schema.decodeUnknownSync(Schema.Struct({ count: Schema.Finite }));
const decodeTokens = Schema.decodeUnknownSync(
  Schema.Struct({ modes: Schema.Struct({ light: Schema.Record(Schema.String, Schema.String) }) }),
);
const decodeError = Schema.decodeUnknownSync(
  Schema.Struct({ ok: Schema.Boolean, error: Schema.String }),
);

describe("pressbed-ui bundle", () => {
  it.effect("bundles stdin to stdout like the library", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "-"], clean);
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout, bundle(clean)[0]);
    }),
  );

  it.effect("bundles for t3-embed", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "-", "--target", "t3-embed"], clean);
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout, bundle(clean, "t3-embed")[0]);
    }),
  );

  it.effect("bundles for postplan: one file that loads nothing from outside, same on a rerun", () =>
    Effect.gen(function* () {
      const linked = clean.replace(
        "</head>",
        '<link rel="stylesheet" href="https://cdn.example.test/x.css"></head>',
      );
      const result = yield* run(["bundle", "-", "--target", "postplan"], linked);
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout, bundle(linked, "postplan")[0]);
      assert.notInclude(result.stdout, "cdn.example.test");
      assert.include(result.stdout, 'http-equiv="Content-Security-Policy"');
      assert.include(result.stdout, "connect-src 'none'");
      assert.strictEqual(bundle(result.stdout, "postplan")[0], result.stdout);
    }),
  );

  it.effect("accepts the pressbed-ui meta alias", () =>
    Effect.gen(function* () {
      const aliased = clean.replace("tailplan-ui", "pressbed-ui");
      const result = yield* run(["bundle", "-"], aliased);
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout, bundle(aliased)[0]);
    }),
  );

  it.effect("prints the page and byte counts with --json", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "-", "--json"], clean);
      assert.strictEqual(result.code, 0);
      const doc = decodeBundle(decodeJson(result.stdout));
      assert.strictEqual(doc.html, bundle(clean)[0]);
      assert.strictEqual(doc.inputBytes, Buffer.byteLength(clean, "utf8"));
    }),
  );

  it.effect("writes a file with -o and replaces a file with --in-place", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const source = join(dir, "in.html");
      const target = join(dir, "out.html");
      yield* fs.writeFileString(source, clean);
      const outResult = yield* run(["bundle", source, "-o", target]);
      assert.strictEqual(outResult.code, 0);
      assert.strictEqual(yield* fs.readFileString(target), bundle(clean)[0]);
      const inPlace = yield* run(["bundle", source, "--in-place"]);
      assert.strictEqual(inPlace.code, 0);
      assert.strictEqual(yield* fs.readFileString(source), bundle(clean)[0]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects --in-place with stdin", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "-", "--in-place"], clean);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "--in-place needs a file");
    }),
  );

  it.effect("fails on a missing file", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "/no/such/file.html"]);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "cannot read /no/such/file.html");
    }),
  );
});

describe("pressbed-ui check", () => {
  it.effect("passes a clean page", () =>
    Effect.gen(function* () {
      const result = yield* run(["check", "-"], bundle(clean)[0]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, "0 errors, 0 warnings");
    }),
  );

  it.effect("fails an unsafe page", () =>
    Effect.gen(function* () {
      const result = yield* run(["check", "-"], unsafe);
      assert.strictEqual(result.code, 1);
      assert.include(result.stdout, "error ui-script");
    }),
  );

  it.effect("fails warnings only with --strict", () =>
    Effect.gen(function* () {
      const stale = bundle(clean)[0].replace(
        /data-tailplan-ui="[^"]*"/u,
        'data-tailplan-ui="0.9.0"',
      );
      const loose = yield* run(["check", "-"], stale);
      const strict = yield* run(["check", "-", "--strict"], stale);
      assert.strictEqual(loose.code, 0);
      assert.strictEqual(strict.code, 1);
      assert.include(strict.stdout, "warning ui-stale-bundle");
    }),
  );

  it.effect("prints a JSON report", () =>
    Effect.gen(function* () {
      const result = yield* run(["check", "-", "--json"], unsafe);
      assert.strictEqual(result.code, 1);
      const doc = decodeCheck(decodeJson(result.stdout));
      assert.deepStrictEqual(doc, { ok: false, file: "-" });
    }),
  );
});

describe("pressbed-ui catalog", () => {
  it.effect("counts every item with --json", () =>
    Effect.gen(function* () {
      const result = yield* run(["catalog", "--json"]);
      assert.strictEqual(result.code, 0);
      const doc = decodeCount(decodeJson(result.stdout));
      assert.strictEqual(doc.count, catalog().items.length);
    }),
  );

  it.effect("shows one slot", () =>
    Effect.gen(function* () {
      const result = yield* run(["catalog", "--slot", "stat-strip"]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, "stat-strip");
    }),
  );

  it.effect("suggests a close slot for a typo", () =>
    Effect.gen(function* () {
      const result = yield* run(["catalog", "--slot", "statt"]);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "Did you mean");
    }),
  );

  it.effect("rejects an unknown category", () =>
    Effect.gen(function* () {
      const result = yield* run(["catalog", "--category", "nope"]);
      assert.strictEqual(result.code, 2);
    }),
  );
});

describe("pressbed-ui tokens", () => {
  it.effect("matches the library for a theme", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--theme", "graphite", "--mode", "light", "--json"]);
      assert.strictEqual(result.code, 0);
      const doc = decodeTokens(decodeJson(result.stdout));
      assert.deepStrictEqual(doc.modes.light, T.modeTokens("theme", "graphite", "light"));
    }),
  );

  it.effect("checks contrast with --check", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--check"]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, "pass");
    }),
  );

  it.effect("checks every context with --all", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--all"]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, "0 failures");
    }),
  );

  it.effect("rejects an unknown theme and prints error JSON with --json", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--theme", "nope", "--json"]);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "pressbed-ui: unknown theme");
      const doc = decodeError(decodeJson(result.stdout));
      assert.isFalse(doc.ok);
    }),
  );

  it.effect("rejects a bad seed", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--seed", "banana"]);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "seed must be a hex color or a hue");
    }),
  );
});

describe("pressbed-ui program", () => {
  it.effect("exits 2 on an unknown command", () =>
    Effect.gen(function* () {
      const result = yield* run(["frobnicate"]);
      assert.strictEqual(result.code, 2);
    }),
  );
});
