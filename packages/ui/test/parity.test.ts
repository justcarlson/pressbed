import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readText, REPO_ROOT } from "../src/assets.ts";
import { bundle, isOptedIn, TARGETS } from "../src/bundler.ts";
import { pyRoundN } from "../src/py.ts";
import * as S from "../src/color/solve.ts";
import * as T from "../src/color/tokens.ts";

const Seed = Schema.Union([Schema.Number, Schema.String]);
const TokenInput = Schema.Struct({
  op: Schema.Literal("tokens"),
  preset: Schema.String,
  mode: Schema.Literals(["light", "dark"]),
  accent: Schema.NullOr(Seed),
  contrast: Schema.Literals(["normal", "more"]),
});
const TokenCase = Schema.Struct({
  id: Schema.String,
  input: TokenInput,
  expected: Schema.Struct({
    tokens: Schema.Record(Schema.String, Schema.String),
    primaryOklch: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]),
  }),
});
const Fixture = Schema.Struct({
  version: Schema.Number,
  cases: Schema.Array(Schema.Unknown),
});

const BundleCase = Schema.Struct({
  id: Schema.String,
  input: Schema.Struct({
    op: Schema.Literal("bundle"),
    html: Schema.String,
    target: Schema.Literals(TARGETS),
  }),
  expected: Schema.Struct({
    html: Schema.String,
    htmlBytes: Schema.Number,
    htmlSha256: Schema.String,
    idempotent: Schema.Boolean,
    optedIn: Schema.Boolean,
    meta: Schema.Struct({
      customCssBytes: Schema.Number,
      hasDarkMode: Schema.Boolean,
      seeds: Schema.Array(Schema.String),
      sha256: Schema.String,
      target: Schema.String,
      uiAccent: Schema.String,
      uiCssBytes: Schema.Number,
      uiSlotCount: Schema.Number,
      uiSurface: Schema.NullOr(Schema.String),
      uiTheme: Schema.NullOr(Schema.String),
      uiVersion: Schema.String,
      uiViz: Schema.NullOr(Schema.String),
      warnings: Schema.Array(Schema.String),
    }),
  }),
});

const decodeFixture = Schema.decodeUnknownSync(Schema.fromJsonString(Fixture));
const decodeTokenCase = Schema.decodeUnknownSync(TokenCase);
const decodeBundleCase = Schema.decodeUnknownSync(BundleCase);
const isBundleCase = Schema.is(
  Schema.Struct({ input: Schema.Struct({ op: Schema.Literal("bundle") }) }),
);
const isTokenCase = Schema.is(
  Schema.Struct({ input: Schema.Struct({ op: Schema.Literal("tokens") }) }),
);

const fixture = decodeFixture(
  readText(join(REPO_ROOT, "tests", "fixtures", "effect_parity", "ui_bundler.json")),
);
const tokenCases = fixture.cases.filter(isTokenCase).map((c) => decodeTokenCase(c));
const bundleCases = fixture.cases.filter(isBundleCase).map((c) => decodeBundleCase(c));

const utf8 = (text: string): number => Buffer.byteLength(text, "utf8");
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const META_TAG = /(<meta\s+name=")tailplan-ui(")/i;

describe("Pigment token parity", () => {
  it.effect("has the golden token cases", () =>
    Effect.sync(() => {
      assert.isAbove(tokenCases.length, 0);
    }),
  );

  for (const c of tokenCases) {
    it.effect(`solves ${c.id}`, () =>
      Effect.sync(() => {
        const accent = c.input.accent ?? undefined;
        const solved = T.modeTokens("theme", c.input.preset, c.input.mode, {
          accent,
          contrast: c.input.contrast,
        });
        const sorted = Object.fromEntries(
          Object.keys(solved)
            .sort()
            .map((key) => [key, solved[key]]),
        );
        assert.deepStrictEqual(sorted, c.expected.tokens);
        const [L, C, H] = S.hexToOklch(solved["primary"] ?? "");
        assert.deepStrictEqual(
          [pyRoundN(L, 4), pyRoundN(C, 4), pyRoundN(H, 2)],
          c.expected.primaryOklch,
        );
      }),
    );
  }
});

describe("Pigment bundler parity", () => {
  it.effect("has the golden bundle cases for both targets", () =>
    Effect.sync(() => {
      assert.isAbove(bundleCases.length, 0);
      for (const target of TARGETS)
        assert.isTrue(bundleCases.some((c) => c.input.target === target));
    }),
  );

  for (const c of bundleCases) {
    it.effect(`bundles ${c.id}`, () =>
      Effect.sync(() => {
        const [html, meta] = bundle(c.input.html, c.input.target);
        assert.strictEqual(html, c.expected.html);
        assert.strictEqual(sha256(html), c.expected.htmlSha256);
        assert.strictEqual(utf8(html), c.expected.htmlBytes);
        assert.deepStrictEqual(
          { ...meta, seeds: [...meta.seeds], warnings: [...meta.warnings] },
          {
            ...c.expected.meta,
            seeds: [...c.expected.meta.seeds],
            warnings: [...c.expected.meta.warnings],
          },
        );
        assert.strictEqual(meta.sha256, c.expected.htmlSha256);
        assert.strictEqual(isOptedIn(c.input.html), c.expected.optedIn);
        const [again] = bundle(html, c.input.target);
        assert.strictEqual(again === html, c.expected.idempotent);
      }),
    );

    it.effect(`accepts the pressbed-ui meta name for ${c.id}`, () =>
      Effect.sync(() => {
        const aliased = c.input.html.replace(META_TAG, "$1pressbed-ui$2");
        const [html, meta] = bundle(aliased, c.input.target);
        const [legacy, legacyMeta] = bundle(c.input.html, c.input.target);
        // The page keeps its own meta name. Everything else matches the legacy page.
        assert.strictEqual(html.replace("pressbed-ui", "tailplan-ui"), legacy);
        assert.strictEqual(isOptedIn(aliased), isOptedIn(c.input.html));
        assert.deepStrictEqual(
          { ...meta, sha256: "", seeds: [...meta.seeds], warnings: [...meta.warnings] },
          {
            ...legacyMeta,
            sha256: "",
            seeds: [...legacyMeta.seeds],
            warnings: [...legacyMeta.warnings],
          },
        );
      }),
    );
  }
});
