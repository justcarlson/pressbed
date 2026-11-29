import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { LIMITS, MissLimiter, RateLimiter } from "../src/store/limiters.ts";
import { python } from "./support/harness.ts";

interface Step {
  readonly t: number;
  readonly limiter: "rate" | "miss";
  readonly op: "allow" | "wait" | "record";
  readonly key: string;
  readonly max: number;
  readonly window: number;
}

const steps: ReadonlyArray<Step> = [
  { t: 100, limiter: "rate", op: "allow", key: "a", max: 2, window: 60 },
  { t: 100, limiter: "rate", op: "allow", key: "a", max: 2, window: 60 },
  { t: 100, limiter: "rate", op: "allow", key: "a", max: 2, window: 60 },
  { t: 130.5, limiter: "rate", op: "allow", key: "a", max: 2, window: 60 },
  { t: 159.9, limiter: "rate", op: "allow", key: "a", max: 2, window: 60 },
  { t: 160, limiter: "rate", op: "allow", key: "a", max: 2, window: 60 },
  { t: 160, limiter: "rate", op: "allow", key: "b", max: 1, window: 3600 },
  { t: 161, limiter: "rate", op: "allow", key: "b", max: 1, window: 3600 },
  { t: 4000, limiter: "rate", op: "allow", key: "b", max: 1, window: 3600 },
  { t: 200, limiter: "miss", op: "wait", key: "m", max: 3, window: 60 },
  { t: 200, limiter: "miss", op: "record", key: "m", max: 3, window: 60 },
  { t: 210, limiter: "miss", op: "record", key: "m", max: 3, window: 60 },
  { t: 215, limiter: "miss", op: "wait", key: "m", max: 3, window: 60 },
  { t: 220, limiter: "miss", op: "record", key: "m", max: 3, window: 60 },
  { t: 221, limiter: "miss", op: "record", key: "m", max: 3, window: 60 },
  { t: 230, limiter: "miss", op: "wait", key: "m", max: 3, window: 60 },
  { t: 259.5, limiter: "miss", op: "wait", key: "m", max: 3, window: 60 },
  { t: 260, limiter: "miss", op: "wait", key: "m", max: 3, window: 60 },
  { t: 281, limiter: "miss", op: "wait", key: "m", max: 3, window: 60 },
];

const numbers = (value: unknown): Array<number> =>
  Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : [];

describe("RateLimiter", () => {
  it.effect("allows `maximum` requests, then returns Retry-After seconds", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const limiter = yield* RateLimiter.make;
      assert.strictEqual(yield* limiter.allow("ip", 2), 0);
      assert.strictEqual(yield* limiter.allow("ip", 2), 0);
      assert.strictEqual(yield* limiter.allow("ip", 2), 61);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(yield* limiter.allow("ip", 2), 31);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(yield* limiter.allow("ip", 2), 0);
    }),
  );

  it.effect("keeps one counter per key and uses the window argument", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const limiter = yield* RateLimiter.make;
      assert.strictEqual(yield* limiter.allow("a", 1, LIMITS.keysWindow), 0);
      assert.strictEqual(yield* limiter.allow("b", 1, LIMITS.keysWindow), 0);
      assert.strictEqual(yield* limiter.allow("a", 1, LIMITS.keysWindow), 3601);
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* limiter.allow("a", 1, LIMITS.keysWindow), 0);
    }),
  );

  it.effect("drops the oldest keys beyond 8192 entries", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const limiter = yield* RateLimiter.make;
      for (let i = 0; i < 8193; i += 1) {
        yield* limiter.allow(`key-${i}`, 1);
      }
      // `key-0` was evicted, so it counts as new; `key-8192` is still counted.
      assert.strictEqual(yield* limiter.allow("key-0", 1), 0);
      assert.strictEqual(yield* limiter.allow("key-8192", 1), 61);
    }),
  );

  it.effect("layer provides a working service", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const limiter = yield* RateLimiter;
      assert.strictEqual(yield* limiter.allow("k", 1), 0);
      assert.strictEqual(yield* limiter.allow("k", 1), 61);
    }).pipe(Effect.provide(RateLimiter.layer)),
  );
});

describe("MissLimiter", () => {
  it.effect("blocks after `maximum` recorded misses until the oldest one ages out", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const limiter = yield* MissLimiter.make;
      assert.strictEqual(yield* limiter.wait("ip", 2), 0);
      yield* limiter.record("ip", 2);
      assert.strictEqual(yield* limiter.wait("ip", 2), 0);
      yield* TestClock.adjust("10 seconds");
      yield* limiter.record("ip", 2);
      yield* limiter.record("ip", 2);
      assert.strictEqual(yield* limiter.wait("ip", 2), 51);
      yield* TestClock.adjust("49 seconds");
      assert.strictEqual(yield* limiter.wait("ip", 2), 2);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* limiter.wait("ip", 2), 0);
    }),
  );

  it.effect("layer provides a working service", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const limiter = yield* MissLimiter;
      yield* limiter.record("k", 1);
      assert.strictEqual(yield* limiter.wait("k", 1), 61);
    }).pipe(Effect.provide(MissLimiter.layer)),
  );
});

describe("limiters against Python", () => {
  it.effect("match the Python results step by step", () =>
    Effect.gen(function* () {
      const expected = numbers(python("limiters", "-", { steps }).results);
      assert.strictEqual(expected.length, steps.length);
      const rate = yield* RateLimiter.make;
      const miss = yield* MissLimiter.make;
      const actual: Array<number> = [];
      for (const step of steps) {
        yield* TestClock.setTime(step.t * 1000);
        if (step.op === "allow") {
          actual.push(yield* rate.allow(step.key, step.max, step.window));
        } else if (step.op === "wait") {
          actual.push(yield* miss.wait(step.key, step.max, step.window));
        } else {
          yield* miss.record(step.key, step.max, step.window);
          actual.push(0);
        }
      }
      assert.deepStrictEqual(actual, expected);
    }),
  );
});
