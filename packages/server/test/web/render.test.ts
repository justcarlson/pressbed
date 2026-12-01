/** Byte-exact parity of the web render port with `tailplan_web/render.py`, through a Python oracle. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate, Schema } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  assetUrl,
  assetsDigest,
  buildId,
  checkReady,
  lookupAsset,
  registerAsset,
  REQUIRED,
  STATIC_DIR,
  WebAssetError,
} from "../../src/web/assets.ts";
import {
  CONNECT_SPEC_DEFAULTS,
  THEME_COLORS,
  THEMES,
  WEB_CSS,
  connectCommands,
  connectSpecs,
  csrfField,
  esc,
  externalLink,
  renderActivate,
  renderConnect,
  renderDashboard,
  renderDetail,
  renderKey,
  renderKeys,
  renderLogin,
  renderSharePage,
  renderSharing,
  renderShareSummary,
  SHARE_ACCESS_LABELS,
  shareAccessOptions,
  shareBackLabel,
  sharingBadges,
  VISIBILITY_LABELS,
  webPage,
} from "../../src/web/render.ts";
import { tempDir } from "../support/harness.ts";

const FIXTURE = join(import.meta.dirname, "..", "fixtures", "render.json.gz");

const OracleOutput = Schema.fromJsonString(
  Schema.Struct({
    now: Schema.String,
    cases: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
    assets: Schema.Record(Schema.String, Schema.Unknown),
  }),
);

// Frozen output of the retired Python `tailplan_web.render`, recorded at tag `pre-prune-2026-12`
// with the clock fixed at 2026-11-29T12:00:00Z.
const oracle = Schema.decodeUnknownSync(OracleOutput)(
  gunzipSync(readFileSync(FIXTURE)).toString("utf8"),
);
const NOW = Date.parse(oracle.now);
const isWebAssetError = Schema.is(WebAssetError);

// The dashboard bundler registers dashboard.js. The test registers the committed bytes.
registerAsset(
  "dashboard.js",
  readFileSync(join(STATIC_DIR, "dashboard.js")),
  "text/javascript; charset=utf-8",
);

type Json = Readonly<Record<string, unknown>>;
type Call = (args: ReadonlyArray<unknown>, kwargs: Json) => unknown;

const isJson = (value: unknown): value is Json =>
  Predicate.isObject(value) && !Array.isArray(value);
const json = (value: unknown): Json => (isJson(value) ? value : {});
const jsonOrNull = (value: unknown): Json | null => (isJson(value) ? value : null);
const text = (value: unknown): string => (Predicate.isString(value) ? value : "");
const textOrNull = (value: unknown): string | null => (Predicate.isString(value) ? value : null);
const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const camel = (name: string): string =>
  name.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase());

/** Python keyword arguments as one options object with camelCase keys, plus the frozen clock. */
const options = <T>(kwargs: Json, withNow = false): T => {
  const entries = Object.entries(kwargs).map(([key, value]) => [camel(key), value] as const);
  return Object.fromEntries(withNow ? [...entries, ["now", NOW]] : entries) as T;
};

const calls: Readonly<Record<string, Call>> = {
  esc: (a) => esc(a[0]),
  csrf_field: (a) => csrfField(a[0]),
  external_link: (a, kw) => externalLink(a[0], text(a[1]), options(kw)),
  sharing_badges: (a) => sharingBadges(json(a[0])),
  web_page: (a, kw) => webPage(a[0], text(a[1]), text(a[2]), jsonOrNull(a[3]), options(kw)),
  render_login: (a, kw) =>
    renderLogin(text(a[0]), text(a[1]), text(a[2]), a[3] === true, options(kw)),
  render_dashboard: (a, kw) =>
    renderDashboard(text(a[0]), json(a[1]), list(a[2]).map(json), options(kw, true)),
  render_sharing: (a, kw) => renderSharing(text(a[0]), json(a[1]), json(a[2]), options(kw, true)),
  render_share_summary: (a, kw) => renderShareSummary(text(a[0]), json(a[1]), options(kw)),
  share_access_options: (a) => shareAccessOptions(json(a[0])),
  share_back_label: (a) => shareBackLabel(text(a[0])),
  render_share_page: (a, kw) =>
    renderSharePage(text(a[0]), json(a[1]), json(a[2]), json(a[3]), options(kw, true)),
  render_activate: (a, kw) =>
    renderActivate(text(a[0]), json(a[1]), textOrNull(a[2]), jsonOrNull(a[3]), options(kw)),
  render_detail: (a, kw) => renderDetail(text(a[0]), json(a[1]), json(a[2]), options(kw, true)),
  render_keys: (a, kw) => renderKeys(text(a[0]), json(a[1]), list(a[2]).map(json), options(kw)),
  render_key: (a, kw) => renderKey(text(a[0]), json(a[1]), json(a[2]), options(kw)),
  connect_commands: (a) =>
    connectCommands(
      text(a[0]),
      textOrNull(a[1]),
      json(a[2]),
      Array.isArray(a[3]) ? a[3].map(text) : null,
    ),
  render_connect: (a, kw) => renderConnect(text(a[0]), json(a[1]), options(kw)),
};

const constants: Readonly<Record<string, unknown>> = {
  WEB_CSS,
  VISIBILITY_LABELS,
  THEMES,
  SHARE_ACCESS_LABELS,
  THEME_COLORS,
  CONNECT_SPEC_DEFAULTS,
};

const envOf = (value: unknown): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(json(value)).filter((entry): entry is [string, string] =>
      Predicate.isString(entry[1]),
    ),
  );

const run = (spec: Json): unknown => {
  if (Predicate.isString(spec["const"])) return constants[spec["const"]];
  const fn = text(spec["fn"]);
  if (fn === "connect_specs") return connectSpecs(envOf(spec["env"]));
  const call = calls[fn];
  assert.isDefined(call, `no TS port for ${fn}`);
  return call(list(spec["args"]), json(spec["kwargs"]));
};

/** Assert text equality, and on a mismatch show where the first difference is. */
const same = (name: string, actual: unknown, expected: unknown): void => {
  if (Predicate.isString(actual) && Predicate.isString(expected) && actual !== expected) {
    let index = 0;
    while (index < actual.length && actual[index] === expected[index]) index += 1;
    assert.strictEqual(
      actual.slice(Math.max(0, index - 60), index + 100),
      expected.slice(Math.max(0, index - 60), index + 100),
      `${name}: first difference at ${index} of ${actual.length}/${expected.length}`,
    );
  }
  assert.deepStrictEqual(actual, expected, name);
};

describe("render parity with Python", () => {
  for (const [name, spec] of Object.entries(oracle.cases)) {
    it.effect(name, () =>
      Effect.sync(() => {
        same(name, run(spec), spec["out"]);
      }),
    );
  }

  it.effect("covers every public render function", () =>
    Effect.sync(() => {
      const used = new Set(Object.values(oracle.cases).map((spec) => spec["fn"]));
      for (const fn of [
        "esc",
        "csrf_field",
        "web_page",
        "render_login",
        "external_link",
        "sharing_badges",
        "render_dashboard",
        "render_sharing",
        "render_share_page",
        "render_share_summary",
        "share_access_options",
        "share_back_label",
        "render_activate",
        "render_detail",
        "render_keys",
        "render_key",
        "render_connect",
        "connect_commands",
        "connect_specs",
      ]) {
        assert.isTrue(used.has(fn), `the oracle has no case for ${fn}`);
      }
    }),
  );
});

describe("web assets", () => {
  const expected = oracle.assets;
  const urls = json(expected["urls"]);

  it.effect("hashes URLs like Python", () =>
    Effect.sync(() => {
      for (const [name, url] of Object.entries(urls)) {
        assert.strictEqual(assetUrl("https://pb.example/", name), url);
      }
    }),
  );

  it.effect("serves dashboard.js with a sha8 etag", () =>
    Effect.sync(() => {
      const hashedName = text(urls["dashboard.js"]).split("/").at(-1) ?? "";
      const asset = lookupAsset(hashedName);
      assert.isDefined(asset);
      assert.strictEqual(asset?.etag, json(expected["dashboard"])["etag"]);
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
        assert.strictEqual(assetsDigest(), expected["digest"]);
        // The id below was computed by the Python `build_id` algorithm over these exact bytes.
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
        assert.strictEqual(id, "634b0351a22e");
        assert.match(id, /^[0-9a-f]{12}$/u);
      }),
    ),
  );

  it.effect("is ready with every required asset", () =>
    Effect.sync(() => {
      assert.deepStrictEqual([...REQUIRED], expected["required"]);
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
