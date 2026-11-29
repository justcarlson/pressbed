/**
 * `RateLimiter` and `MissLimiter`: ports of the Python classes of the same names.
 *
 * Time comes from `Clock.monotonicTimeNanos`, so a test drives them with `TestClock` and sleeps
 * for no real time. Entries are capped at 8192 keys, oldest first (LRU).
 */
import { Clock, Context, Effect, Layer, Ref } from "effect";

/** Limits that `tailplan_server.py` passes to its limiters. */
export const LIMITS = {
  /** Unknown draft requests per source before the viewer 404 limiter blocks (`--viewer-404-limit`). */
  viewer404: 30,
  /** Unknown or expired device codes per source IP per 60 seconds. */
  deviceMiss: 15,
  /** Connect codes per account per hour. */
  connectCode: 10,
  connectCodeWindow: 3600,
  /** Upload and check requests per source IP and per API key, per 60 seconds. */
  uploadIp: 60,
  uploadKey: 30,
  /** Sign-in attempts per source IP per 60 seconds. */
  login: 20,
  backchannel: 60,
  deviceStart: 10,
  devicePoll: 60,
  /** API keys created per account per hour. */
  keysPerHour: 10,
  keysWindow: 3600,
} as const;

const MAX_ENTRIES = 8192;

/** Seconds a client must wait, from the Python `max(1, int(window - elapsed) + 1)`. */
const retryAfter = (windowSeconds: number, elapsedSeconds: number): number =>
  Math.max(1, Math.trunc(windowSeconds - elapsedSeconds) + 1);

/** Monotonic seconds, like Python `time.monotonic()`: a wall-clock step cannot move a window. */
const nowSeconds = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1e9);

const touch = <V>(map: Map<string, V>, key: string, value: V): void => {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next();
    if (oldest.done === true) {
      break;
    }
    map.delete(oldest.value);
  }
};

interface Counter {
  readonly start: number;
  readonly count: number;
}

export interface RateLimiterShape {
  /** Count one request. Returns `0` when allowed, else the seconds to wait (`Retry-After`). */
  readonly allow: (key: string, maximum: number, window?: number) => Effect.Effect<number>;
}

export class RateLimiter extends Context.Service<RateLimiter, RateLimiterShape>()(
  "@pressbed/server/RateLimiter",
) {
  static readonly make: Effect.Effect<RateLimiterShape> = Effect.gen(function* () {
    const entries = yield* Ref.make(new Map<string, Counter>());
    const allow = (key: string, maximum: number, window = 60) =>
      Effect.flatMap(nowSeconds, (now) =>
        Ref.modify(entries, (map) => {
          const found = map.get(key) ?? { start: now, count: 0 };
          const fresh = now - found.start >= window ? { start: now, count: 0 } : found;
          touch(map, key, { start: fresh.start, count: fresh.count + 1 });
          const wait = fresh.count >= maximum ? retryAfter(window, now - fresh.start) : 0;
          return [wait, map] as const;
        }),
      );
    return { allow };
  });

  static readonly layer = Layer.effect(RateLimiter, RateLimiter.make);
}

export interface MissLimiterShape {
  /** Seconds to wait when the key is over its limit, else `0`. */
  readonly wait: (key: string, maximum: number, window?: number) => Effect.Effect<number>;
  /** Record one miss for the key. */
  readonly record: (key: string, maximum: number, window?: number) => Effect.Effect<void>;
}

const dropOld = (hits: Array<number>, now: number, window: number): void => {
  while (hits.length > 0 && now - (hits[0] ?? now) >= window) {
    hits.shift();
  }
};

export class MissLimiter extends Context.Service<MissLimiter, MissLimiterShape>()(
  "@pressbed/server/MissLimiter",
) {
  static readonly make: Effect.Effect<MissLimiterShape> = Effect.gen(function* () {
    const entries = yield* Ref.make(new Map<string, Array<number>>());
    const wait = (key: string, maximum: number, window = 60) =>
      Effect.flatMap(nowSeconds, (now) =>
        Ref.modify(entries, (map) => {
          const hits = map.get(key);
          if (hits === undefined || hits.length === 0) {
            return [0, map] as const;
          }
          dropOld(hits, now, window);
          if (hits.length < maximum) {
            return [0, map] as const;
          }
          return [retryAfter(window, now - (hits[0] ?? now)), map] as const;
        }),
      );
    const record = (key: string, maximum: number, window = 60) =>
      Effect.flatMap(nowSeconds, (now) =>
        Ref.update(entries, (map) => {
          const hits = map.get(key) ?? [];
          dropOld(hits, now, window);
          if (hits.length < maximum) {
            hits.push(now);
          }
          touch(map, key, hits);
          return map;
        }),
      );
    return { wait, record };
  });

  static readonly layer = Layer.effect(MissLimiter, MissLimiter.make);
}
