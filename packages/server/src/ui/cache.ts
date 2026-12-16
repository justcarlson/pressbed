/**
 * The dashboard's stale-while-revalidate cache: the last answers of recent queries, so a tab or a
 * page that was seen swaps in at once. It lives outside the Model (a page holds one), and `reset`
 * starts it over when the app mounts. A mutation bumps the epoch: an entry from an older epoch still
 * shows at once, then a quiet fetch replaces it.
 */
import type { DashboardData } from "./model.ts";

/** Queries kept. The least recently used one goes first. */
export const CACHE_SIZE = 32;

/** An answer older than this is shown, then fetched again. */
export const STALE_MS = 15_000;

export interface CacheEntry {
  readonly data: DashboardData;
  readonly fetchedAt: number;
  readonly epoch: number;
}

let entries = new Map<string, CacheEntry>();
let epoch = 0;
const inflight = new Set<string>();

/** Start over: no entries, epoch 0, nothing in flight. */
export const resetCache = (): void => {
  entries = new Map();
  epoch = 0;
  inflight.clear();
};

/** The count of changes made so far. A fetch that started before a change is older than it. */
export const currentEpoch = (): number => epoch;

/** Note a change that makes cached answers old. */
export const bumpEpoch = (): number => {
  epoch += 1;
  return epoch;
};

/** The entry of `key`, now the most recently used, or `undefined`. */
export const cacheGet = (key: string): CacheEntry | undefined => {
  const entry = entries.get(key);
  if (entry === undefined) return undefined;
  entries.delete(key);
  entries.set(key, entry);
  return entry;
};

/** Keep `data` for `key`. `at` is the epoch the fetch began in. */
export const cachePut = (key: string, data: DashboardData, at: number = epoch): void => {
  entries.delete(key);
  entries.set(key, { data, fetchedAt: Date.now(), epoch: at });
  while (entries.size > CACHE_SIZE) {
    const oldest = entries.keys().next();
    if (oldest.done === true) break;
    entries.delete(oldest.value);
  }
};

/** An entry to fetch again: it is old, or a change came after it. */
export const isStale = (entry: CacheEntry): boolean =>
  Date.now() - entry.fetchedAt > STALE_MS || entry.epoch < epoch;

/** `true` when the key has an entry that needs no fetch. */
export const isFresh = (key: string): boolean => {
  const entry = entries.get(key);
  return entry !== undefined && !isStale(entry);
};

/** Claim `key` for a prefetch. `false` when one is already running. */
export const claim = (key: string): boolean => {
  if (inflight.has(key)) return false;
  inflight.add(key);
  return true;
};

export const release = (key: string): void => {
  inflight.delete(key);
};

/**
 * Note a change: the epoch moves and each entry goes through `patch`. `undefined` drops the entry;
 * any other answer is current. `patch` that returns its input unchanged still marks it current, so
 * a change that does not touch an entry must return `undefined`, or `evictAll`.
 */
export const mutate = (patch: (data: DashboardData) => DashboardData | undefined): void => {
  const next = bumpEpoch();
  for (const [key, entry] of entries) {
    const data = patch(entry.data);
    if (data === undefined) entries.delete(key);
    else entries.set(key, { ...entry, data, epoch: next });
  }
};

/** Drop every entry. The epoch moves, so a fetch in flight is older than the change. */
export const evictAll = (): void => {
  bumpEpoch();
  entries.clear();
};
