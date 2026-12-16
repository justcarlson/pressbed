/**
 * The write-invalidated read cache of the dashboard.
 *
 * Every write of the Store bumps one generation counter, which also empties the cache. A read
 * that began before a write never stores its result: the counter moved while it ran. So a cached
 * value is always the value of the newest generation, and the cache never needs a clock.
 */
import { Effect } from "effect";

/** The most entries kept at once. The oldest one goes first. */
const MAX_ENTRIES = 128;

export interface CatalogCache {
  /** Count of writes since the Store opened. */
  readonly generation: () => number;
  /** Record a write: the counter moves and the cache empties. */
  readonly bump: () => void;
  /** The value of `key` for the current generation, computed once per generation. */
  readonly memo: <A, E, R>(key: string, compute: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export const makeCatalogCache = (): CatalogCache => {
  let generation = 0;
  const entries = new Map<string, unknown>();
  return {
    generation: () => generation,
    bump: () => {
      generation += 1;
      entries.clear();
    },
    memo: <A, E, R>(key: string, compute: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        if (entries.has(key)) {
          // The cache holds each key's own value type: `memo` is the only writer.
          return Effect.succeed(entries.get(key) as A);
        }
        const started = generation;
        return Effect.tap(compute, (value) =>
          Effect.sync(() => {
            if (generation !== started) {
              return;
            }
            if (entries.size >= MAX_ENTRIES) {
              const oldest = entries.keys().next();
              if (oldest.done !== true) {
                entries.delete(oldest.value);
              }
            }
            entries.set(key, value);
          }),
        );
      }),
  };
};
