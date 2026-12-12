/** Hashed web assets and the connect command specs. The values were recorded from the Python port. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assetUrl,
  assetsDigest,
  buildId,
  checkReady,
  lookupAsset,
  registerAsset,
  REQUIRED,
  WebAssetError,
} from "../../src/web/assets.ts";
import { connectSpecs } from "../../src/web/connect.ts";
import { tempDir } from "../support/harness.ts";

const isWebAssetError = Schema.is(WebAssetError);

// The dashboard bundler registers dashboard.js at runtime. The test registers fixed synthetic
// bytes, so the pinned hash and digest never move when the dashboard UI changes.
registerAsset(
  "dashboard.js",
  Buffer.from("/* synthetic dashboard.js for assets.test.ts */\n", "utf8"),
  "text/javascript; charset=utf-8",
);

const URLS: Readonly<Record<string, string>> = {
  "tailplan-mark.svg": "https://pb.example/assets/tailplan-mark.9bfa7c74.svg",
  "geist-sans.woff2": "https://pb.example/assets/geist-sans.3626eba5.woff2",
  "fonts/geist-mono.woff2": "https://pb.example/assets/geist-mono.5d93ee62.woff2",
  "dashboard.js": "https://pb.example/assets/dashboard.ce45972f.js",
};

describe("web assets", () => {
  it.effect("hashes URLs like Python", () =>
    Effect.sync(() => {
      for (const [name, url] of Object.entries(URLS)) {
        assert.strictEqual(assetUrl("https://pb.example/", name), url);
      }
    }),
  );

  it.effect("serves dashboard.js with a sha8 etag", () =>
    Effect.sync(() => {
      const hashedName = (URLS["dashboard.js"] ?? "").split("/").at(-1) ?? "";
      const asset = lookupAsset(hashedName);
      assert.isDefined(asset);
      assert.strictEqual(asset?.etag, '"ce45972f"');
      assert.strictEqual(asset?.contentType, "text/javascript; charset=utf-8");
      assert.match(hashedName, /^dashboard\.[0-9a-f]{8}\.js$/u);
    }),
  );

  it.effect("rejects a path that is not a hashed asset", () =>
    Effect.sync(() => {
      assert.isUndefined(lookupAsset("../package.json"));
      assert.isUndefined(lookupAsset("geist-sans.woff2"));
    }),
  );

  it.effect("matches the Python digest and build id", () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.strictEqual(
          assetsDigest(),
          "f240e476d041cd33df901397e14212182ab42617bcca92aeb97129e12b615b00",
        );
        // The id mixes in `assetsDigest()`, so it is pinned to the synthetic dashboard.js above.
        // The algorithm matches the Python `build_id`.
        const dir = yield* tempDir;
        const files: Readonly<Record<string, string>> = {
          "_c.py": "c\n",
          "B.py": "bee\n",
          "a.py": "ay\n",
        };
        writeFileSync(join(dir, "server.py"), "server entry\n");
        for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
        const id = buildId(
          join(dir, "server.py"),
          Object.keys(files).map((name) => join(dir, name)),
        );
        assert.strictEqual(id, "e37945cb7e25");
      }),
    ),
  );

  it.effect("is ready with every required asset", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        [...REQUIRED],
        ["tailplan-mark.svg", "geist-sans.woff2", "geist-mono.woff2", "dashboard.js"],
      );
      checkReady();
    }),
  );

  it.effect("fails with WebAssetError for an unknown asset", () =>
    Effect.sync(() => {
      const failure = Effect.try({
        try: () => assetUrl("https://pb.example", "nope.css"),
        catch: (cause) => cause,
      });
      const result = Effect.runSync(Effect.flip(failure));
      assert.isTrue(isWebAssetError(result));
    }),
  );
});

describe("connect specs", () => {
  it.effect("reads process.env by default", () =>
    Effect.suspend(() => {
      const keys = ["PRESSBED_CONNECT_NPX_SPEC", "TAILPLAN_CONNECT_NPX_SPEC"] as const;
      const saved = keys.map((key) => process.env[key]);
      for (const key of keys) Reflect.deleteProperty(process.env, key);
      process.env["PRESSBED_CONNECT_NPX_SPEC"] = "github:acme/env#v2";
      return Effect.sync(() => {
        assert.strictEqual(connectSpecs()["npx"], "github:acme/env#v2");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            keys.forEach((key, index) => {
              const value = saved[index];
              if (value === undefined) Reflect.deleteProperty(process.env, key);
              else process.env[key] = value;
            });
          }),
        ),
      );
    }),
  );
});
