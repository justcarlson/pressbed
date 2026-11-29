/**
 * Golden parity: every case in `tests/fixtures/effect_parity/markdown_brief.json` was produced by the
 * Python renderer. The Effect port must give the same body, hash, byte count and frozen metadata,
 * or the same error message.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { dumps } from "@pressbed/ui/pyjson";
import { render } from "../src/render.ts";

const SORTED = { sortKeys: true, compact: true } as const;

const Input = Schema.Struct({
  kind: Schema.String,
  content: Schema.String,
  filename: Schema.String,
  theme: Schema.String,
  typography: Schema.NullOr(Schema.String),
});

const Failure = Schema.Struct({ error: Schema.String });
const Success = Schema.Struct({
  body: Schema.String,
  htmlSha256: Schema.String,
  htmlBytes: Schema.Finite,
  frozen: Schema.Record(Schema.String, Schema.Json),
});

const Case = Schema.Struct({
  id: Schema.String,
  input: Input,
  expected: Schema.Union([Failure, Success]),
});
const Fixture = Schema.Struct({ version: Schema.Literal(1), cases: Schema.Array(Case) });

const FIXTURE = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "tests",
  "fixtures",
  "effect_parity",
  "markdown_brief.json",
);
const fixture = Schema.decodeUnknownSync(Schema.fromJsonString(Fixture))(
  readFileSync(FIXTURE, "utf8"),
);

type Input = Schema.Schema.Type<typeof Input>;
type Success = Schema.Schema.Type<typeof Success>;
type Failure = Schema.Schema.Type<typeof Failure>;

const isFailure = Schema.is(Failure);
const isSuccess = Schema.is(Success);

const run = (input: Input) =>
  render(input.content, {
    format: input.kind === "brief" ? "markdown" : input.kind,
    filename: input.filename,
    theme: input.theme,
    layout: input.kind === "brief" ? "brief" : "reading",
    typography: input.typography ?? undefined,
  });

const MAIN = /<main>([\s\S]*)<\/main>/;

const failures = fixture.cases.flatMap((entry) =>
  isFailure(entry.expected) ? [{ ...entry, expected: entry.expected }] : [],
);
const successes = fixture.cases.flatMap((entry) =>
  isSuccess(entry.expected) ? [{ ...entry, expected: entry.expected }] : [],
);

describe("markdown and brief parity with the Python renderer", () => {
  it("covers every fixture case", () => {
    assert.strictEqual(failures.length + successes.length, fixture.cases.length);
    assert.isAbove(successes.length, 0);
    assert.isAbove(failures.length, 0);
  });

  for (const entry of successes) {
    it.effect(`renders ${entry.id}`, () =>
      Effect.gen(function* () {
        const expected: Success = entry.expected;
        const { doc, frozen } = yield* run(entry.input);
        const body = (MAIN.exec(doc) ?? [])[1];
        assert.strictEqual(body, expected.body);
        assert.strictEqual(
          createHash("sha256").update(doc, "utf8").digest("hex"),
          expected.htmlSha256,
        );
        assert.strictEqual(Buffer.byteLength(doc, "utf8"), expected.htmlBytes);
        assert.strictEqual(dumps(frozen, SORTED), dumps(expected.frozen, SORTED));
        assert.deepStrictEqual(Object.keys(frozen).sort(), Object.keys(expected.frozen).sort());
      }),
    );
  }

  for (const entry of failures) {
    it.effect(`rejects ${entry.id}`, () =>
      Effect.gen(function* () {
        const expected: Failure = entry.expected;
        const fault = yield* run(entry.input).pipe(Effect.flip);
        assert.strictEqual(fault.message, expected.error);
      }),
    );
  }
});
