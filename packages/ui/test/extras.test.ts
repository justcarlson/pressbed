/**
 * Parity of the smaller modules (lint, verify, catalog, icons, difflib, validate, JSON writer)
 * against values that the Python package produced. Regenerate with `fixtures/generate_extras.py`.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { join } from "node:path";
import { readText } from "../src/assets.ts";
import * as V from "../src/color/validate.ts";
import { getCloseMatches } from "../src/difflib.ts";
import { iconNames, iconSprite, UnknownIcon } from "../src/icons.ts";
import { lint } from "../src/lint.ts";
import { dumps } from "../src/pyjson.ts";
import { catalog, getItem, knownSlots } from "../src/registry.ts";
import { verifyHtml } from "../src/verify.ts";

const Issue = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  fix: Schema.NullOr(Schema.String),
  line: Schema.NullOr(Schema.Finite),
});
const VerifyIssue = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  line: Schema.NullOr(Schema.Finite),
});
const Extras = Schema.Struct({
  lint: Schema.Array(Schema.Struct({ html: Schema.String, issues: Schema.Array(Issue) })),
  verify: Schema.Array(
    Schema.Struct({
      html: Schema.String,
      optedIn: Schema.Boolean,
      bundled: Schema.Boolean,
      slotCount: Schema.Finite,
      slots: Schema.Record(Schema.String, Schema.Finite),
      errors: Schema.Array(VerifyIssue),
      warnings: Schema.Array(VerifyIssue),
    }),
  ),
  catalog: Schema.Unknown,
  knownSlots: Schema.Array(Schema.String),
  iconNames: Schema.Array(Schema.String),
  iconSpriteAll: Schema.String,
  iconSpriteSome: Schema.Struct({ names: Schema.Array(Schema.String), sprite: Schema.String }),
  difflib: Schema.Array(
    Schema.Struct({ word: Schema.String, n: Schema.Finite, matches: Schema.Array(Schema.String) }),
  ),
  validate: Schema.Struct({
    all: Schema.Array(Schema.String),
    bad: Schema.Array(Schema.String),
    badMore: Schema.Array(Schema.String),
    good: Schema.Array(Schema.String),
    greys: Schema.Array(Schema.String),
    badTokens: Schema.Record(Schema.String, Schema.String),
    badMoreTokens: Schema.Record(Schema.String, Schema.String),
  }),
  json: Schema.Array(
    Schema.Struct({
      value: Schema.Unknown,
      plain: Schema.String,
      indent2: Schema.String,
      compactSorted: Schema.String,
      sorted: Schema.String,
    }),
  ),
});

const extras = Schema.decodeUnknownSync(Schema.fromJsonString(Extras))(
  readText(join(import.meta.dirname, "fixtures", "ui_extras.json")),
);

const orNull = <A>(value: A | undefined): A | null => value ?? null;

describe("lint parity", () => {
  for (const [index, sample] of extras.lint.entries()) {
    it.effect(`lints sample ${index}`, () =>
      Effect.sync(() => {
        const issues = lint(sample.html).map((i) => ({
          code: i.code,
          message: i.message,
          fix: orNull(i.fix),
          line: orNull(i.line),
        }));
        assert.deepStrictEqual(issues, sample.issues);
      }),
    );
  }
});

describe("verify parity", () => {
  for (const [index, sample] of extras.verify.entries()) {
    it.effect(`verifies page ${index}`, () =>
      Effect.sync(() => {
        const report = verifyHtml(sample.html);
        const plain = (items: typeof report.errors) =>
          items.map((i) => ({ code: i.code, message: i.message, line: orNull(i.line) }));
        assert.strictEqual(report.optedIn, sample.optedIn);
        assert.strictEqual(report.bundled, sample.bundled);
        assert.strictEqual(report.slotCount, sample.slotCount);
        assert.deepStrictEqual(report.slots, sample.slots);
        assert.deepStrictEqual(plain(report.errors), sample.errors);
        assert.deepStrictEqual(plain(report.warnings), sample.warnings);
        assert.strictEqual(report.ok, sample.errors.length === 0 && sample.warnings.length === 0);
      }),
    );
  }
});

describe("catalog parity", () => {
  it.effect("matches the Python catalog", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(catalog(), extras.catalog);
    }),
  );

  it.effect("lists the same known slots", () =>
    Effect.sync(() => {
      assert.deepStrictEqual([...knownSlots()].sort(), [...extras.knownSlots].sort());
    }),
  );

  it.effect("finds an item by slot or subslot", () =>
    Effect.sync(() => {
      assert.strictEqual(
        Option.map(getItem("stat"), (i) => i.slot).pipe(Option.getOrElse(() => "")),
        "stat-strip",
      );
      assert.isTrue(Option.isNone(getItem("no-such-slot")));
    }),
  );
});

describe("icon parity", () => {
  it.effect("lists the icon names", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(iconNames(), extras.iconNames);
    }),
  );

  it.effect("builds the full sprite", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* iconSprite(), extras.iconSpriteAll);
    }),
  );

  it.effect("builds a sprite for chosen icons and drops repeats", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* iconSprite(extras.iconSpriteSome.names),
        extras.iconSpriteSome.sprite,
      );
    }),
  );

  it.effect("fails on an unknown icon", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(iconSprite(["no-such-icon"]));
      assert.instanceOf(failure, UnknownIcon);
    }),
  );
});

describe("difflib parity", () => {
  for (const entry of extras.difflib) {
    it.effect(`matches "${entry.word}" with n=${entry.n}`, () =>
      Effect.sync(() => {
        assert.deepStrictEqual(
          getCloseMatches(entry.word, [...extras.knownSlots], entry.n),
          entry.matches,
        );
      }),
    );
  }
});

describe("validate parity", () => {
  it.effect("passes every shipped theme, surface, accent, and viz set", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(V.validateAll(), extras.validate.all);
    }),
  );

  it.effect("reports contrast failures with the Python wording", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        V.checkMode(extras.validate.badTokens, { label: "t:" }),
        extras.validate.bad,
      );
      assert.deepStrictEqual(
        V.checkMode(extras.validate.badMoreTokens, { contrast: "more", label: "m:" }),
        extras.validate.badMore,
      );
    }),
  );

  it.effect("reports CVD failures with the Python wording", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        V.checkCvd(
          Array.from({ length: 8 }, () => "#777777"),
          "g:",
        ),
        extras.validate.greys,
      );
    }),
  );
});

describe("JSON writer parity", () => {
  for (const [index, entry] of extras.json.entries()) {
    it.effect(`dumps value ${index} like Python`, () =>
      Effect.sync(() => {
        assert.strictEqual(dumps(entry.value), entry.plain);
        assert.strictEqual(dumps(entry.value, { indent: 2 }), entry.indent2);
        assert.strictEqual(
          dumps(entry.value, { sortKeys: true, compact: true }),
          entry.compactSorted,
        );
        assert.strictEqual(dumps(entry.value, { sortKeys: true }), entry.sorted);
      }),
    );
  }
});
