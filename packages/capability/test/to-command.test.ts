import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";
import { CliOutput, Command } from "effect/cli";
import { TestConsole } from "effect/testing";

import { defineContract, implement, toCommand, toFlagName } from "../src/index.ts";
import { approved, camel, echo, greet, mixed, parseLine, surface } from "./fixtures.ts";

const TestLayer = Layer.mergeAll(
  TestConsole.layer,
  CliOutput.layer(CliOutput.defaultFormatter({ colors: false })),
).pipe(Layer.provideMerge(NodeServices.layer));

type TestServices = Layer.Success<typeof TestLayer>;

/** Each test gets its own console, so printed lines never leak between tests. */
const test = {
  effect: (name: string, body: () => Effect.Effect<void, unknown, TestServices>) =>
    it.effect(name, () => body().pipe(Effect.provide(TestLayer))),
};

const decodeInvalidInputEnvelope = Schema.decodeUnknownSync(
  Schema.Struct({
    error: Schema.TaggedStruct("InvalidInput", { message: Schema.String }),
    ok: Schema.Literal(false),
  }),
);

const run = <const Name extends string, Input, E, R, ContextInput>(
  command: Command.Command<Name, Input, ContextInput, E, R>,
  args: readonly string[],
) => Command.runWith(command, { version: "0.0.0" })(args);

const lastLine = TestConsole.logLines.pipe(Effect.map((lines) => parseLine(lines.at(-1))));
const rawLastLine = TestConsole.logLines.pipe(Effect.map((lines) => String(lines.at(-1))));

describe("toFlagName", () => {
  it("turns camelCase into kebab-case", () => {
    assert.strictEqual(toFlagName("maxUses"), "max-uses");
    assert.strictEqual(toFlagName("text"), "text");
    assert.strictEqual(toFlagName("someLongFieldName"), "some-long-field-name");
    assert.strictEqual(toFlagName("v2Tag"), "v2-tag");
  });
});

describe("toCommand", () => {
  describe("flags and arguments", () => {
    test.effect("maps fields to flags and prints encoded JSON", () =>
      Effect.gen(function* mapsFields() {
        yield* run(toCommand(echo), ["--text", "hi", "--times", "2"]);
        assert.deepStrictEqual(yield* lastLine, { text: "hihi" });
      }),
    );

    test.effect("lets optional fields be omitted", () =>
      Effect.gen(function* optionalFields() {
        yield* run(toCommand(echo), ["--text", "hi"]);
        assert.deepStrictEqual(yield* lastLine, { text: "hi" });
      }),
    );

    test.effect("spells a camelCase field as a kebab-case flag", () =>
      Effect.gen(function* kebab() {
        yield* run(toCommand(camel), ["--max-uses", "3", "--use-tag", "x"]);
        assert.deepStrictEqual(yield* lastLine, { maxUses: 3 });
      }),
    );

    test.effect("handles booleans, literals and JSON-valued fields", () =>
      Effect.gen(function* otherKinds() {
        yield* run(toCommand(mixed), ["--enabled", "--mode", "slow", "--tags", '["a","b"]']);
        assert.deepStrictEqual(yield* lastLine, { enabled: true, mode: "slow", tags: ["a", "b"] });
      }),
    );

    test.effect("reads positional arguments and renders through the supplied function", () =>
      Effect.gen(function* positional() {
        const command = toCommand(greet, {
          positional: ["name"],
          render: ({ greeting }) => `>> ${greeting}`,
        });

        yield* run(command, ["rat"]);
        assert.strictEqual(yield* rawLastLine, ">> hello rat");
      }),
    );

    test.effect("sets CurrentSurface to cli", () =>
      Effect.gen(function* cliSurface() {
        yield* run(toCommand(surface), []);
        assert.deepStrictEqual(yield* lastLine, { surface: "cli" });
      }),
    );
  });

  describe("--json", () => {
    test.effect("wraps the encoded output in an ok envelope", () =>
      Effect.gen(function* jsonSuccess() {
        const command = toCommand(greet, {
          positional: ["name"],
          render: ({ greeting }) => `>> ${greeting}`,
        });

        yield* run(command, ["rat", "--json"]);
        assert.deepStrictEqual(yield* lastLine, { data: { greeting: "hello rat" }, ok: true });
      }),
    );

    test.effect("prints the encoded typed failure and still fails", () =>
      Effect.gen(function* jsonFailure() {
        const subject = yield* run(toCommand(greet), ["--name", "nobody", "--json"]).pipe(
          Effect.catchTag("NotFound", ({ subject: who }) => Effect.succeed(who)),
        );

        assert.strictEqual(subject, "nobody");
        assert.deepStrictEqual(yield* lastLine, {
          error: { _tag: "NotFound", subject: "nobody" },
          ok: false,
        });
      }),
    );

    test.effect("prints nothing for a failure without --json", () =>
      Effect.gen(function* plainFailure() {
        yield* run(toCommand(greet), ["--name", "nobody"]).pipe(Effect.flip);
        assert.deepStrictEqual(yield* TestConsole.logLines, []);
      }),
    );

    test.effect("encodes a decode failure as InvalidInput", () =>
      Effect.gen(function* invalidInput() {
        yield* run(toCommand(camel), ["--max-uses", "0", "--json"]).pipe(
          Effect.catchTag("InvalidInput", () => Effect.void),
        );

        const printed = decodeInvalidInputEnvelope(yield* lastLine);
        assert.include(printed.error.message, "maxUses");
      }),
    );
  });

  describe("optional and transformed fields", () => {
    const flagged = implement(
      defineContract("flagged", {
        description: "Optional boolean",
        failure: Schema.Never,
        input: Schema.Struct({ verbose: Schema.optionalKey(Schema.Boolean) }),
        output: Schema.Struct({
          seen: Schema.Boolean,
          verbose: Schema.optionalKey(Schema.Boolean),
        }),
      }),
      ({ verbose }) =>
        Effect.succeed(verbose === undefined ? { seen: false } : { seen: true, verbose }),
    );

    test.effect("leaves an omitted optional boolean flag out of the input", () =>
      Effect.gen(function* omitted() {
        yield* run(toCommand(flagged), []);
        assert.deepStrictEqual(yield* lastLine, { seen: false });
      }),
    );

    test.effect("sets an optional boolean flag with --flag and --no-flag", () =>
      Effect.gen(function* explicit() {
        yield* run(toCommand(flagged), ["--verbose"]);
        assert.deepStrictEqual(yield* lastLine, { seen: true, verbose: true });

        yield* run(toCommand(flagged), ["--no-verbose"]);
        assert.deepStrictEqual(yield* lastLine, { seen: true, verbose: false });
      }),
    );

    const counted = implement(
      defineContract("counted", {
        description: "Number from a string",
        failure: Schema.Never,
        input: Schema.Struct({ count: Schema.FiniteFromString }),
        output: Schema.Struct({ doubled: Schema.Finite }),
      }),
      ({ count }) => Effect.succeed({ doubled: count * 2 }),
    );

    test.effect("decodes a transformed field once, from its encoded form", () =>
      Effect.gen(function* transformed() {
        yield* run(toCommand(counted), ["--count", "21"]);
        assert.deepStrictEqual(yield* lastLine, { doubled: 42 });
      }),
    );

    const labelled = implement(
      defineContract("labelled", {
        description: "JSON field with a transform",
        failure: Schema.Never,
        input: Schema.Struct({
          meta: Schema.Struct({ label: Schema.OptionFromNullOr(Schema.String) }),
          note: Schema.optionalKey(
            Schema.Struct({ label: Schema.OptionFromNullOr(Schema.String) }),
          ),
        }),
        output: Schema.Struct({ label: Schema.String }),
      }),
      ({ meta }) => Effect.succeed({ label: Option.getOrElse(meta.label, () => "none") }),
    );

    test.effect("decodes a JSON flag through the field schema exactly once", () =>
      Effect.gen(function* jsonField() {
        yield* run(toCommand(labelled), ["--meta", '{"label":"x"}']);
        assert.deepStrictEqual(yield* lastLine, { label: "x" });

        yield* run(toCommand(labelled), ["--meta", '{"label":null}']);
        assert.deepStrictEqual(yield* lastLine, { label: "none" });
      }),
    );

    test.effect("decodes a JSON positional argument through the field schema once", () =>
      Effect.gen(function* jsonArgument() {
        yield* run(toCommand(labelled, { positional: ["meta"] }), ['{"label":"y"}']);
        assert.deepStrictEqual(yield* lastLine, { label: "y" });
      }),
    );

    const confirmed = implement(
      defineContract("confirmed", {
        description: "Has a yes field but needs no approval",
        failure: Schema.Never,
        input: Schema.Struct({ yes: Schema.String }),
        output: Schema.Struct({ yes: Schema.String }),
      }),
      ({ yes }) => Effect.succeed({ yes }),
    );

    test.effect("keeps a yes input field when the capability needs no approval", () =>
      Effect.gen(function* yesField() {
        yield* run(toCommand(confirmed), ["--yes", "maybe"]);
        assert.deepStrictEqual(yield* lastLine, { yes: "maybe" });
      }),
    );
  });

  describe("approval", () => {
    test.effect("refuses a needsApproval capability without --yes", () =>
      Effect.gen(function* refused() {
        const capability = yield* run(toCommand(approved), ["--message", "go", "--json"]).pipe(
          Effect.catchTag("ApprovalDenied", ({ capabilityName }) => Effect.succeed(capabilityName)),
        );

        assert.strictEqual(capability, "approved");
        assert.deepStrictEqual(yield* lastLine, {
          error: {
            _tag: "ApprovalDenied",
            capabilityName: "approved",
            reason: "Approval is required",
          },
          ok: false,
        });
      }),
    );

    test.effect("approves with --yes", () =>
      Effect.gen(function* yes() {
        yield* run(toCommand(approved), ["--message", "go", "--yes"]);
        assert.deepStrictEqual(yield* lastLine, { ok: true });
      }),
    );
  });

  it("rejects an input field that shadows a reserved flag at compile time", () => {
    const clash = implement(
      defineContract("clash", {
        description: "Has a json field",
        failure: Schema.Never,
        input: Schema.Struct({ json: Schema.String }),
        output: Schema.String,
      }),
      ({ json }) => Effect.succeed(json),
    );

    // @ts-expect-error `json` is the reserved --json flag
    const command = toCommand(clash);
    assert.isDefined(command);
  });
});
