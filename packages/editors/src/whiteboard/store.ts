/**
 * The board's data, kept the way a shared board needs. The database is the truth, and what a
 * person did shows at once: the shapes on screen are the last snapshot with every write that has
 * not landed yet laid over it, so a poll that carries an older copy cannot pull a shape back.
 *
 * Writes go one at a time per document and in parallel across documents. Each carries the
 * revision it was made against (`ifMatch`). A write that meets a newer revision reads the
 * document, takes that revision and tries again.
 */
import { Effect } from "effect";
import type { BoardDb, BoardDoc, DbError } from "./bridge.ts";
import {
  type Change,
  type Command,
  EMPTY_HISTORY,
  type History,
  applyChanges,
  record,
  stepBack,
  stepForward,
} from "./commands.ts";
import { type NodePatch, type Shape, isNode } from "./shapes.ts";

/** How many times a write rebases onto a newer revision before it gives up. */
const REBASES = 3;
/** How many snapshots a write is remembered for: an older copy of its document is ignored until then. */
const GUARD_SNAPSHOTS = 3;

interface Stored {
  readonly rev: number;
  readonly data: Shape["data"];
  readonly raw: object;
}
interface Queued {
  readonly seq: number;
  readonly change: Change;
}
interface Guard {
  readonly rev: number;
  readonly gone: boolean;
  readonly age: number;
}

type Outcome =
  | { readonly kind: "done"; readonly rev: number | undefined }
  | { readonly kind: "stale" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed"; readonly message: string };

export interface BoardStore {
  /** The shapes to show: the last snapshot with every pending write laid over it. */
  readonly shapes: () => ReadonlyMap<string, Shape>;
  /** What each stored document held, to bring back unknown fields on an undo of a delete. */
  readonly raws: () => ReadonlyMap<string, object>;
  /** Do a command. `false` when this person may not edit. */
  readonly dispatch: (command: Command) => boolean;
  readonly undo: () => boolean;
  readonly redo: () => boolean;
  readonly canUndo: () => boolean;
  readonly canRedo: () => boolean;
  /** Read the database and take what it holds. Gives `false` when the list could not be read. */
  readonly refresh: Effect.Effect<boolean>;
  /** Writes sent or waiting. */
  readonly pending: () => number;
  readonly canEdit: () => boolean;
  readonly setCanEdit: (value: boolean) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

export interface StoreOptions {
  readonly canEdit: boolean;
  /** Start a background effect. */
  readonly run: (effect: Effect.Effect<void>) => void;
  /** A write that could not land. */
  readonly onError?: (message: string) => void;
}

export const makeBoardStore = (db: BoardDb, options: StoreOptions): BoardStore => {
  const canonical = new Map<string, Stored>();
  const queues = new Map<string, Array<Queued>>();
  const draining = new Set<string>();
  const guards = new Map<string, Guard>();
  const listeners = new Set<() => void>();
  const state = { seq: 0, canEdit: options.canEdit, history: EMPTY_HISTORY as History };
  let cache: { readonly stamp: number; readonly shapes: ReadonlyMap<string, Shape> } | undefined;
  let stamp = 0;

  const queued = (): ReadonlyArray<Queued> =>
    [...queues.values()].flat().sort((a, b) => a.seq - b.seq);

  const notify = (): void => {
    stamp += 1;
    for (const listener of listeners) {
      listener();
    }
  };

  const shapes = (): ReadonlyMap<string, Shape> => {
    if (cache !== undefined && cache.stamp === stamp) {
      return cache.shapes;
    }
    const base = new Map<string, Shape>(
      [...canonical].map(([id, doc]) => [id, { id, data: doc.data }]),
    );
    const next = applyChanges(
      base,
      queued().map((entry) => entry.change),
    );
    const sorted = new Map([...next].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    cache = { stamp, shapes: sorted };
    return sorted;
  };

  const settle = (id: string, entry: Queued): void => {
    const rest = (queues.get(id) ?? []).filter((one) => one.seq !== entry.seq);
    if (rest.length === 0) {
      queues.delete(id);
    } else {
      queues.set(id, rest);
    }
  };

  const mergeInto = (id: string, patch: NodePatch, rev: number): void => {
    const doc = canonical.get(id);
    if (doc !== undefined && isNode(doc.data)) {
      canonical.set(id, {
        rev,
        data: { ...doc.data, ...patch },
        raw: { ...doc.raw, ...patch },
      });
    }
  };

  const land = (id: string, change: Change, rev: number): void => {
    if (change.op === "create") {
      canonical.set(id, { rev, data: change.data, raw: change.raw ?? change.data });
    } else if (change.op === "patch") {
      mergeInto(id, change.patch, rev);
    } else {
      canonical.delete(id);
    }
    guards.set(id, { rev, gone: change.op === "remove", age: 0 });
  };

  const known = (id: string): number => canonical.get(id)?.rev ?? guards.get(id)?.rev ?? 0;

  const take = (doc: BoardDoc): void => {
    canonical.set(doc.id, { rev: doc.rev, data: doc.data, raw: doc.raw });
  };

  const send = (change: Change, rev: number): Effect.Effect<Outcome> => {
    const write: Effect.Effect<number | undefined | void, DbError> =
      change.op === "create"
        ? db.set(change.id, change.raw ?? change.data, rev)
        : change.op === "patch"
          ? db.update(change.id, change.patch, rev)
          : db.remove(change.id, rev);
    return write.pipe(
      Effect.match({
        onSuccess: (value): Outcome => ({
          kind: "done",
          rev: typeof value === "number" ? value : undefined,
        }),
        onFailure: (error): Outcome =>
          error.stale
            ? { kind: "stale" }
            : error.missing
              ? { kind: "missing" }
              : { kind: "failed", message: error.reason },
      }),
    );
  };

  /** Write one change, rebasing on a newer revision when the write meets one. */
  const writeOne = (entry: Queued): Effect.Effect<void> =>
    Effect.gen(function* write() {
      const { change } = entry;
      const { id } = change;
      let rev = change.op === "create" ? 0 : known(id);
      for (let attempt = 0; attempt <= REBASES; attempt += 1) {
        const outcome = yield* send(change, rev);
        if (outcome.kind === "done") {
          const base = change.op === "create" ? 0 : rev;
          land(id, change, outcome.rev ?? base + 1);
          return;
        }
        if (outcome.kind === "missing") {
          // The document is gone. A delete has nothing left to do; any other write is moot.
          if (change.op !== "remove") {
            canonical.delete(id);
            guards.set(id, { rev: known(id), gone: true, age: 0 });
          }
          return;
        }
        if (outcome.kind === "failed") {
          options.onError?.(outcome.message);
          return;
        }
        // Stale: read the document that won, take its revision, and go again.
        const head = yield* db.get(id);
        if (head === undefined) {
          if (change.op === "create") {
            rev = 0;
          } else {
            canonical.delete(id);
            guards.set(id, { rev: known(id), gone: true, age: 0 });
            return;
          }
        } else {
          take(head);
          rev = head.rev;
        }
      }
      options.onError?.("The shape changed too often to save.");
    });

  const drain = (id: string): Effect.Effect<void> =>
    Effect.gen(function* drainOne() {
      for (;;) {
        const entry = queues.get(id)?.[0];
        if (entry === undefined) {
          break;
        }
        yield* writeOne(entry);
        settle(id, entry);
        notify();
      }
      draining.delete(id);
    });

  const enqueue = (changes: ReadonlyArray<Change>): void => {
    for (const change of changes) {
      state.seq += 1;
      queues.set(change.id, [...(queues.get(change.id) ?? []), { seq: state.seq, change }]);
    }
    notify();
    for (const change of changes) {
      if (!draining.has(change.id)) {
        draining.add(change.id);
        options.run(drain(change.id));
      }
    }
  };

  const apply = (docs: ReadonlyArray<BoardDoc>): void => {
    const seen = new Set<string>();
    for (const doc of docs) {
      seen.add(doc.id);
      const guard = guards.get(doc.id);
      // An older copy of a document this page has written since: the write wins until the list catches up.
      if (guard !== undefined && (guard.gone ? doc.rev <= guard.rev : doc.rev < guard.rev)) {
        continue;
      }
      take(doc);
    }
    for (const id of canonical.keys()) {
      // A document missing from the list is gone, unless this page wrote it and the list is older.
      if (!seen.has(id) && !guards.has(id)) {
        canonical.delete(id);
      }
    }
    for (const [id, guard] of guards) {
      if (guard.age + 1 >= GUARD_SNAPSHOTS) {
        guards.delete(id);
      } else {
        guards.set(id, { ...guard, age: guard.age + 1 });
      }
    }
    notify();
  };

  const refresh = db.list.pipe(
    Effect.map((docs) => {
      if (docs === undefined) {
        return false;
      }
      apply(docs);
      return true;
    }),
  );

  const run = (
    found: { readonly run: ReadonlyArray<Change>; readonly history: History } | undefined,
  ): boolean => {
    if (!state.canEdit || found === undefined) {
      return false;
    }
    state.history = found.history;
    enqueue(found.run);
    return true;
  };

  return {
    shapes,
    raws: () => new Map([...canonical].map(([id, doc]) => [id, doc.raw])),
    dispatch: (command) => {
      if (!state.canEdit) {
        return false;
      }
      state.history = record(state.history, command);
      enqueue(command.forward);
      return true;
    },
    undo: () => run(stepBack(state.history)),
    redo: () => run(stepForward(state.history)),
    canUndo: () => state.canEdit && state.history.undo.length > 0,
    canRedo: () => state.canEdit && state.history.redo.length > 0,
    refresh,
    pending: () => queued().length,
    canEdit: () => state.canEdit,
    setCanEdit: (value) => {
      state.canEdit = value;
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};
