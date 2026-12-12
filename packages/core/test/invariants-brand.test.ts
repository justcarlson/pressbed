/**
 * `Brand.resolveEnv` is the one reader of every `PRESSBED_<K>` / `TAILPLAN_<K>` pair. It must fail
 * closed: two different non-blank values are an `EnvConflictError`, never a silent pick. These
 * properties guard that contract and the trim and fallback rules over arbitrary values.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import * as fc from "fast-check";
import { resolveEnv } from "../src/brand.ts";
import type { Environ } from "../src/brand.ts";

const RUNS = 200;
const SEED = 20261209;

const suffixArb = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,15}$/);
const spaceArb = fc.constantFrom("", " ", "\t", "\n", "  \r\n ");
/** A value with no edge whitespace and at least one visible character. */
const coreArb = fc
  .string({ minLength: 1, maxLength: 24 })
  .map((text) => text.trim())
  .filter((text) => text !== "");
const padded = (core: string, left: string, right: string) => left + core + right;
const paddedArb = fc.tuple(coreArb, spaceArb, spaceArb);
const blankArb = fc.oneof(fc.constant(undefined), spaceArb);

const read = (suffix: string, environ: Environ, fallback = "dflt") =>
  Effect.exit(
    resolveEnv(suffix, {
      environ,
      default: fallback,
      warn: () => Effect.void,
      warnedKeys: new Set(),
    }),
  );

const env = (suffix: string, next: string | undefined, legacy: string | undefined): Environ => ({
  [`PRESSBED_${suffix}`]: next,
  [`TAILPLAN_${suffix}`]: legacy,
});

describe("resolveEnv invariants", () => {
  it.effect("two different non-blank values always fail with EnvConflictError", () =>
    Effect.gen(function* () {
      const cases = fc.sample(
        fc.tuple(suffixArb, paddedArb, paddedArb).filter(([, [a], [b]]) => a !== b),
        { numRuns: RUNS, seed: SEED },
      );
      for (const [suffix, [a, al, ar], [b, bl, br]] of cases) {
        const exit = yield* read(suffix, env(suffix, padded(a, al, ar), padded(b, bl, br)));
        assert.isTrue(Exit.isFailure(exit), `${suffix}: ${a} vs ${b}`);
        const error = yield* Effect.flip(
          resolveEnv(suffix, { environ: env(suffix, a, b), warnedKeys: new Set() }),
        );
        assert.strictEqual(error.newKey, `PRESSBED_${suffix}`);
        assert.strictEqual(error.legacyKey, `TAILPLAN_${suffix}`);
      }
    }),
  );

  it.effect("equal values after trimming resolve to the trimmed value", () =>
    Effect.gen(function* () {
      const cases = fc.sample(fc.tuple(suffixArb, coreArb, spaceArb, spaceArb, spaceArb), {
        numRuns: RUNS,
        seed: SEED + 1,
      });
      for (const [suffix, core, a, b, c] of cases) {
        const exit = yield* read(suffix, env(suffix, padded(core, a, b), padded(core, c, a)));
        assert.deepStrictEqual(exit, Exit.succeed(core));
      }
    }),
  );

  it.effect("one non-blank side resolves to that side, trimmed", () =>
    Effect.gen(function* () {
      const cases = fc.sample(fc.tuple(suffixArb, paddedArb, blankArb, fc.boolean()), {
        numRuns: RUNS,
        seed: SEED + 2,
      });
      for (const [suffix, [core, left, right], blank, legacySide] of cases) {
        const value = padded(core, left, right);
        const environ = legacySide ? env(suffix, blank, value) : env(suffix, value, blank);
        assert.deepStrictEqual(yield* read(suffix, environ), Exit.succeed(core));
      }
    }),
  );

  it.effect("both sides blank resolve to the default, and other suffixes never leak in", () =>
    Effect.gen(function* () {
      const cases = fc.sample(
        fc
          .tuple(suffixArb, suffixArb, blankArb, blankArb, coreArb, coreArb)
          .filter(([a, b]) => a !== b),
        { numRuns: RUNS, seed: SEED + 3 },
      );
      for (const [suffix, other, next, legacy, fallback, noise] of cases) {
        const environ = { ...env(other, noise, `${noise}-x`), ...env(suffix, next, legacy) };
        assert.deepStrictEqual(yield* read(suffix, environ, fallback), Exit.succeed(fallback));
      }
    }),
  );
});
