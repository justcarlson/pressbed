import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { golden } from "./support/golden.ts";
import * as brand from "../src/brand.ts";

const EnvCase = Schema.Struct({
  value: Schema.optionalKey(Schema.String),
  warnings: Schema.optionalKey(Schema.Array(Schema.String)),
  error: Schema.optionalKey(Schema.String),
});
const Oracle = Schema.Struct({
  constants: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Array(Schema.String), Schema.Array(Schema.Finite)]),
  ),
  env: Schema.Record(Schema.String, EnvCase),
  headers: Schema.Record(Schema.String, Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
  agents: Schema.Record(Schema.String, Schema.Boolean),
  kdf: Schema.String,
  cookies: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});
const decodeOracle = Schema.decodeUnknownSync(Schema.fromJsonString(Oracle));

const python = decodeOracle(golden("brand", "brand"));

describe("brand parity with pressbed_brand.py", () => {
  it("exports every Python constant with the same value", () => {
    const exported: Readonly<Record<string, unknown>> = brand;
    const names = Object.keys(python.constants);
    assert.isAbove(names.length, 40);
    for (const name of names) {
      const expected = python.constants[name];
      const actual = exported[name];
      // Python bytes arrive as arrays of numbers; the TypeScript label is a Uint8Array.
      assert.deepStrictEqual(
        actual instanceof Uint8Array ? Array.from(actual) : actual,
        expected,
        name,
      );
    }
  });

  it("derives the permanent KDF label", () => {
    assert.strictEqual(brand.kdfPurposeLabel("view"), python.kdf);
    assert.strictEqual(brand.kdfPurposeLabel("view"), "tailplan-view-v1");
  });

  it.effect("resolves environment names like Python", () =>
    Effect.gen(function* () {
      const environ = {
        PRESSBED_A: "new",
        TAILPLAN_A: "old",
        TAILPLAN_B: "legacy",
        PRESSBED_C: "same",
        TAILPLAN_C: "same",
      };
      for (const [suffix, expected] of Object.entries(python.env)) {
        const warnings: Array<string> = [];
        const result = yield* brand
          .resolveEnv(suffix, {
            environ,
            default: "dflt",
            warn: (message) => Effect.sync(() => void warnings.push(message)),
            warnedKeys: new Set(),
          })
          .pipe(
            Effect.map((value) => ({ value, warnings })),
            Effect.catchTag("EnvConflictError", (error) =>
              Effect.succeed({ error: error.message }),
            ),
          );
        assert.deepStrictEqual<unknown>(result, expected, suffix);
      }
    }),
  );

  it.effect("warns once per legacy suffix", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const options = {
        environ: { TAILPLAN_X: "v" },
        warn: (message: string) => Effect.sync(() => void warnings.push(message)),
        warnedKeys: new Set<string>(),
      };
      assert.strictEqual(yield* brand.resolveEnv("X", options), "v");
      assert.strictEqual(yield* brand.resolveEnv("X", options), "v");
      assert.deepStrictEqual(warnings, ["TAILPLAN_X is deprecated; use PRESSBED_X instead"]);
    }),
  );

  it.effect("treats whitespace-only values as unset and trims the rest", () =>
    Effect.gen(function* () {
      const warn = () => Effect.void;
      const environ = {
        PRESSBED_BLANK: "  \t ",
        TAILPLAN_BLANK: "legacy",
        PRESSBED_PADDED: "  value\n",
        PRESSBED_ONLY_BLANK: " ",
      };
      assert.strictEqual(yield* brand.resolveEnv("BLANK", { environ, warn }), "legacy");
      assert.strictEqual(yield* brand.resolveEnv("PADDED", { environ, warn }), "value");
      assert.strictEqual(
        yield* brand.resolveEnv("ONLY_BLANK", { environ, warn, default: "d" }),
        "d",
      );
    }),
  );

  it("builds draft headers in the Python order", () => {
    assert.deepStrictEqual(brand.draftResponseHeaders("d1", 3), python.headers["plain"]);
    assert.deepStrictEqual(
      brand.draftResponseHeaders("d1", "4", { contentSha256: "abc", chrome: "on" }),
      python.headers["full"],
    );
  });

  it("recognises share CLI user agents", () => {
    for (const [agent, expected] of Object.entries(python.agents)) {
      assert.strictEqual(brand.isCliUserAgent(agent), expected, agent);
    }
    assert.isFalse(brand.isCliUserAgent(undefined));
    assert.isFalse(brand.isCliUserAgent(null));
  });

  it("prefers the new cookie name", () => {
    const jar = { p: "x", l: "y" };
    assert.deepStrictEqual(brand.resolveCookie(jar, "p", "l"), Option.some(python.cookies["both"]));
    assert.deepStrictEqual(
      brand.resolveCookie({ p: "", l: "y" }, "p", "l"),
      Option.some(python.cookies["legacy"]),
    );
    assert.isTrue(Option.isNone(brand.resolveCookie({}, "p", "l")));
    assert.isNull(python.cookies["none"]);
  });
});
