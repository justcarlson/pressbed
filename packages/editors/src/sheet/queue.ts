/**
 * The save queue. Every document of the sheet (`meta/sheet`, each `rows/<id>`) is saved on its own
 * with `If-Match`: the revision this tab last saw. A save that finds the document has moved (a
 * 409) is never forced. The queue reads what is there now and merges it three ways with what this
 * tab started from and what this tab wants. Cells only one side changed merge on their own. Cells
 * both sides changed become a conflict: the local change stays, nothing is written, and the person
 * picks "Keep mine" or "Use theirs".
 *
 * The queue is also the one copy of the sheet's documents. The grid draws from `snapshot()`, so
 * what shows is always what is saved or waiting to be saved.
 */
import { Effect } from "effect";
import { mergeThreeWay, sameData, type Data } from "./model.ts";

/** What a read of one document found. `unknown` is a failed read: it never means "gone". */
export type Fetched =
  | { readonly kind: "doc"; readonly rev: number; readonly data: Data }
  | { readonly kind: "missing" }
  | { readonly kind: "unknown" };

/** What a write found. `stale` is the 409: the document is not at the revision that was sent. */
export type Outcome =
  | { readonly kind: "saved"; readonly rev: number }
  | { readonly kind: "stale" }
  | { readonly kind: "failed" };

export interface QueueEnv {
  /** Create or replace a document. `ifMatch` 0 means it must not exist yet. */
  readonly put: (path: string, data: Data, ifMatch: number) => Effect.Effect<Outcome>;
  readonly remove: (path: string, ifMatch: number) => Effect.Effect<Outcome>;
  readonly fetch: (path: string) => Effect.Effect<Fetched>;
  /** Called when the status or the content changed. */
  readonly notify: () => void;
}

export type SaveStatus = "saved" | "saving" | "error" | "conflict";

interface Entry {
  /** The revision this tab last saw. 0 when the document does not exist. */
  rev: number;
  /** The body at that revision. */
  base: Data | undefined;
  /** The body this tab wants. `undefined` deletes the document. */
  local: Data | undefined;
  dirty: boolean;
  /** Set when a save met a change it could not merge. */
  clash: { readonly rev: number; readonly data: Data | undefined } | undefined;
}

export interface SaveQueue {
  /** Set documents. A `data` of `undefined` deletes. The save starts with `flush`. */
  readonly stage: (writes: ReadonlyArray<{ path: string; data: Data | undefined }>) => void;
  readonly flush: Effect.Effect<void>;
  /** Take a read from the store. A document with local changes is left as it is. */
  readonly observe: (path: string, fetched: Fetched) => void;
  /** Every path with a copy here. */
  readonly paths: () => ReadonlyArray<string>;
  readonly revOf: (path: string) => number | undefined;
  /** Every document as it is here, local changes included. */
  readonly snapshot: () => ReadonlyMap<string, Data>;
  readonly status: () => SaveStatus;
  /** Whether a change is waiting to be saved. */
  readonly pending: () => boolean;
  readonly resolve: (choice: "mine" | "theirs") => Effect.Effect<void>;
}

const MAX_STALE = 3;

export const makeSaveQueue = (env: QueueEnv): SaveQueue => {
  const entries = new Map<string, Entry>();
  let busy = false;
  let again = false;
  let failing = false;
  /** The document whose save is on its way. A read of it may be older than a change made since. */
  let active: string | undefined;

  const current = (entry: Entry): Data | undefined => (entry.dirty ? entry.local : entry.base);

  const stage: SaveQueue["stage"] = (writes) => {
    for (const write of writes) {
      const entry = entries.get(write.path) ?? {
        rev: 0,
        base: undefined,
        local: undefined,
        dirty: false,
        clash: undefined,
      };
      entry.local = write.data;
      entry.dirty = !sameData(entry.local, entry.base);
      entries.set(write.path, entry);
    }
    env.notify();
  };

  /** A save of this document succeeded, or it was already what the store holds. */
  const settled = (path: string, entry: Entry): void => {
    entry.dirty = false;
    entry.clash = undefined;
    if (entry.base === undefined) {
      entries.delete(path);
    }
  };

  const settle = (path: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      let stale = 0;
      while (true) {
        const entry = entries.get(path);
        if (entry === undefined || !entry.dirty || entry.clash !== undefined) {
          return;
        }
        const sent = entry.local;
        if (sent === undefined && entry.rev === 0) {
          settled(path, entry);
          return;
        }
        const outcome = yield* sent === undefined
          ? env.remove(path, entry.rev)
          : env.put(path, sent, entry.rev);
        if (outcome.kind === "failed") {
          failing = true;
          return;
        }
        if (outcome.kind === "saved") {
          failing = false;
          entry.rev = sent === undefined ? 0 : outcome.rev;
          entry.base = sent;
          // An edit made while the save was in flight may have undone it: whether the document is
          // still different is a question for the new base, not the old one.
          entry.dirty = !sameData(entry.local, entry.base);
          if (!entry.dirty) {
            settled(path, entry);
            return;
          }
          continue;
        }
        stale += 1;
        const theirs = yield* env.fetch(path);
        if (theirs.kind === "unknown" || stale > MAX_STALE) {
          failing = true;
          return;
        }
        const theirData = theirs.kind === "doc" ? theirs.data : undefined;
        const theirRev = theirs.kind === "doc" ? theirs.rev : 0;
        const merged = mergeThreeWay(entry.base, entry.local, theirData);
        if (merged.kind === "conflict") {
          entry.clash = { rev: theirRev, data: theirData };
          return;
        }
        entry.rev = theirRev;
        entry.base = theirData;
        entry.local = merged.data;
        entry.dirty = !sameData(merged.data, theirData);
        if (!entry.dirty) {
          settled(path, entry);
          return;
        }
      }
    });

  const drain: Effect.Effect<void> = Effect.gen(function* () {
    do {
      again = false;
      for (const path of Array.from(entries.keys())) {
        active = path;
        yield* settle(path).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              active = undefined;
            }),
          ),
        );
      }
    } while (again);
  });

  const flush: Effect.Effect<void> = Effect.suspend(() => {
    if (busy) {
      again = true;
      return Effect.void;
    }
    busy = true;
    return drain.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          busy = false;
          env.notify();
        }),
      ),
    );
  });

  const observe: SaveQueue["observe"] = (path, fetched) => {
    const entry = entries.get(path);
    if (fetched.kind === "unknown" || entry?.dirty === true || path === active) {
      return;
    }
    if (fetched.kind === "missing") {
      if (entry !== undefined) {
        entries.delete(path);
        env.notify();
      }
      return;
    }
    if (entry === undefined) {
      entries.set(path, {
        rev: fetched.rev,
        base: fetched.data,
        local: fetched.data,
        dirty: false,
        clash: undefined,
      });
      env.notify();
    } else if (fetched.rev > entry.rev) {
      entry.rev = fetched.rev;
      entry.base = fetched.data;
      entry.local = fetched.data;
      env.notify();
    }
  };

  const clashed = (): ReadonlyArray<Entry> =>
    [...entries.values()].filter((entry) => entry.clash !== undefined);

  const resolve: SaveQueue["resolve"] = (choice) =>
    Effect.suspend(() => {
      for (const [path, entry] of Array.from(entries)) {
        const clash = entry.clash;
        if (clash === undefined) {
          continue;
        }
        entry.rev = clash.rev;
        entry.base = clash.data;
        entry.clash = undefined;
        if (choice === "theirs") {
          entry.local = clash.data;
          entry.dirty = false;
          if (clash.data === undefined) {
            entries.delete(path);
          }
        } else {
          entry.dirty = true;
        }
      }
      env.notify();
      return flush;
    });

  return {
    stage,
    flush,
    observe,
    paths: () => Array.from(entries.keys()),
    revOf: (path) => entries.get(path)?.rev,
    snapshot: () =>
      new Map(
        Array.from(entries).flatMap(([path, entry]): ReadonlyArray<readonly [string, Data]> => {
          const data = current(entry);
          return data === undefined ? [] : [[path, data] as const];
        }),
      ),
    status: () => {
      if (clashed().length > 0) {
        return "conflict";
      }
      if (failing && [...entries.values()].some((entry) => entry.dirty)) {
        return "error";
      }
      return busy || [...entries.values()].some((entry) => entry.dirty) ? "saving" : "saved";
    },
    pending: () => [...entries.values()].some((entry) => entry.dirty),
    resolve,
  };
};
