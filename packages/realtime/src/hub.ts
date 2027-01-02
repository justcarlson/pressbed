/**
 * The artifact event hub: in-process pub-sub over the `artifact_events` log. The log gives every
 * event its sequence number and lets a client resume from a cursor; the hub only fans out what the
 * log already holds. The host calls `notify` after each commit; a one-second timer is the net for
 * writers that do not.
 */
import { Deferred, Duration, Effect, Option, Semaphore } from "effect";
import type { Scope } from "effect";

import { bodyValue, deleteOf, headOf, isoOf, revOf, toWire } from "./events.ts";
import type { LogRow, RealtimeEvent, WireEvent } from "./events.ts";
import { makeTrimClock } from "./log.ts";

/** A document as the hub needs it to build a `doc` event. */
export interface DocState {
  readonly rev: number;
  readonly body: string;
}

/** What the hub reads. The host's error type stays the host's: the hub never lets it escape. */
export interface HubSource<E> {
  /** The newest sequence ever issued. */
  readonly head: Effect.Effect<number, E>;
  /** Rows past a cursor, oldest first; one artifact's own rows when `draftId` is set. */
  readonly since: (
    seq: number,
    limit: number,
    draftId?: string,
  ) => Effect.Effect<ReadonlyArray<LogRow>, E>;
  /** The newest sequence a trim removed (0 when none): a cursor below it may have missed rows. */
  readonly floor: Effect.Effect<number, E>;
  readonly doc: (draftId: string, path: string) => Effect.Effect<DocState | undefined, E>;
  /** Remove old log rows. */
  readonly trim: Effect.Effect<void, E>;
  /** A string that changes whenever any access epoch moves. */
  readonly epochs: Effect.Effect<string, E>;
}

/** Facts one batch of events shares, so a draft and its grants load once per batch. */
export type Memo = Map<string, unknown>;

export interface Subscriber {
  /** The draft id to follow, or `undefined` for every artifact the viewer may see. */
  readonly artifact: string | undefined;
  /** Set to join the presence list of `artifact`. */
  readonly login: string | undefined;
  readonly authorize: (event: RealtimeEvent, memo: Memo) => Effect.Effect<boolean>;
  readonly send: (event: WireEvent) => void;
  /** Whether this subscriber's access still stands. `undefined` when nothing can be revoked. */
  readonly recheck?: Effect.Effect<boolean> | undefined;
  /** The access was lost: tell the client and end the stream. */
  readonly revoke: () => void;
  /** The server is going away: end the stream. */
  readonly close: Effect.Effect<void>;
}

export interface Subscription {
  readonly unsubscribe: Effect.Effect<void>;
}

export interface ReadOptions {
  readonly artifact: string | undefined;
  readonly authorize: (event: RealtimeEvent, memo: Memo) => Effect.Effect<boolean>;
  readonly limit: number;
}

export interface ReadResult {
  readonly events: ReadonlyArray<WireEvent>;
  readonly nextSeq: number;
  /** The log could not be read. `nextSeq` is the cursor the caller passed, so nothing is skipped. */
  readonly failed: boolean;
}

export interface ArtifactHub {
  /** Fan out whatever the log holds past the cursor. Call after a commit. */
  readonly notify: Effect.Effect<void>;
  /** Follow the log. A `since` replays the log past it first; `undefined` starts at the live head. */
  readonly subscribe: (
    subscriber: Subscriber,
    since: number | undefined,
  ) => Effect.Effect<Subscription | undefined>;
  /** Read past a cursor with replay rules and authorization applied. Does not subscribe. */
  readonly read: (since: number, options: ReadOptions) => Effect.Effect<ReadResult>;
  /** Resolve once the cursor passes `seq`, or after `millis`. */
  readonly wait: (seq: number, millis: number) => Effect.Effect<void>;
  readonly head: Effect.Effect<number>;
  /** The sorted logins in one artifact's presence list. */
  readonly here: (artifact: string) => ReadonlyArray<string>;
  /** Re-check every subscriber that can lose access. */
  readonly recheckAll: Effect.Effect<void>;
  /** End every stream, within `millis`, and refuse new ones. */
  readonly drain: (millis: number) => Effect.Effect<void>;
  readonly size: () => number;
  /** True once `drain` ran: the server is going away and a long-poll should answer now. */
  readonly draining: () => boolean;
}

const PAGE = 500;
const MAX_REPLAY = 5_000;
const TICK = Duration.seconds(1);

interface Entry {
  readonly subscriber: Subscriber;
}

export const makeHub = <E>(
  source: HubSource<E>,
  now: Effect.Effect<number>,
): Effect.Effect<ArtifactHub, E, Scope.Scope> =>
  Effect.gen(function* hub() {
    const entries = new Set<Entry>();
    const waiters = new Set<Deferred.Deferred<void>>();
    const lock = yield* Semaphore.make(1);
    const trimClock = makeTrimClock();
    let cursor = yield* source.head;
    let epochs = yield* source.epochs;
    let draining = false;

    const quiet = <A>(effect: Effect.Effect<A, E>, fallback: A): Effect.Effect<A> =>
      Effect.catch(effect, () => Effect.succeed(fallback));

    const resolve = (row: LogRow): Effect.Effect<RealtimeEvent | undefined> =>
      Effect.gen(function* resolveRow() {
        const base = {
          seq: Number(row.seq),
          time: isoOf(Number(row.created_at)),
          a: row.draft_id,
          by: row.actor,
        };
        if (row.kind === "doc.put" || row.kind === "doc.delete") {
          if (row.path === null) {
            return undefined;
          }
          const current = yield* quiet(source.doc(row.draft_id, row.path), undefined);
          if (row.kind === "doc.put") {
            // A put that a later put or a delete replaced is not news; its successor is.
            return current === undefined || current.rev !== revOf(row)
              ? undefined
              : {
                  ...base,
                  type: "doc" as const,
                  path: row.path,
                  data: {
                    path: row.path,
                    v: current.rev,
                    deleted: false,
                    data: bodyValue(current.body),
                  },
                };
          }
          return current !== undefined
            ? undefined
            : {
                ...base,
                type: "doc" as const,
                path: row.path,
                data: { path: row.path, v: 0, deleted: true, data: null },
              };
        }
        if (row.kind === "version" || row.kind === "meta") {
          const head = headOf(row);
          return head === undefined
            ? undefined
            : {
                ...base,
                type: row.kind,
                data: { head: head.head, title: head.title },
              };
        }
        if (row.kind === "delete") {
          const removed = deleteOf(row);
          return removed === undefined
            ? undefined
            : {
                ...base,
                type: "delete" as const,
                data: { head: removed.head, title: removed.title },
                was: removed.was,
              };
        }
        return undefined;
      });

    /** Resolve and authorize the log rows one subscriber may see, in order. */
    const collectRows = (
      rows: ReadonlyArray<LogRow>,
      artifact: string | undefined,
      authorize: (event: RealtimeEvent, memo: Memo) => Effect.Effect<boolean>,
      memo: Memo,
    ): Effect.Effect<ReadonlyArray<WireEvent>> =>
      Effect.gen(function* collect() {
        const events: Array<WireEvent> = [];
        for (const row of rows) {
          if (artifact !== undefined && artifact !== row.draft_id) {
            continue;
          }
          const event = yield* resolve(row);
          if (event !== undefined && (yield* authorize(event, memo))) {
            events.push(toWire(event));
          }
        }
        return events;
      });

    /** Deliver rows to the subscribers they concern. Each row resolves once. */
    const deliver = (rows: ReadonlyArray<LogRow>, memo: Memo) =>
      Effect.gen(function* deliverRows() {
        for (const row of rows) {
          const targets = [...entries].filter(
            ({ subscriber }) =>
              subscriber.artifact === undefined || subscriber.artifact === row.draft_id,
          );
          if (targets.length === 0) {
            continue;
          }
          const event = yield* resolve(row);
          if (event === undefined) {
            continue;
          }
          const wire = toWire(event);
          for (const { subscriber } of targets) {
            if (yield* subscriber.authorize(event, memo)) {
              subscriber.send(wire);
            }
          }
        }
      });

    const wake = Effect.gen(function* wakeAll() {
      for (const waiter of waiters) {
        yield* Deferred.succeed(waiter, undefined);
      }
    });

    const pumpInner = Effect.gen(function* pump() {
      const before = cursor;
      for (let round = 0; round < 20; round += 1) {
        const rows = yield* quiet(source.since(cursor, PAGE), []);
        const last = rows.at(-1);
        if (last === undefined) {
          break;
        }
        if (trimClock.note(rows.length)) {
          yield* quiet(source.trim, undefined);
        }
        yield* deliver(rows, new Map());
        cursor = Number(last.seq);
        if (rows.length < PAGE) {
          break;
        }
      }
      if (cursor !== before) {
        yield* wake;
      }
    });

    const pump = lock.withPermit(pumpInner);

    const hereList = (artifact: string): ReadonlyArray<string> =>
      [
        ...new Set(
          [...entries]
            .map(({ subscriber }) => subscriber)
            .filter((s) => s.artifact === artifact && s.login !== undefined)
            .map((s) => s.login ?? ""),
        ),
      ].sort();

    const hereEvent = (artifact: string, time: number): WireEvent => ({
      seq: 0,
      time: isoOf(time),
      a: artifact,
      type: "here",
      by: "",
      data: hereList(artifact),
    });

    const announce = (artifact: string) =>
      Effect.gen(function* announceHere() {
        const event = hereEvent(artifact, yield* now);
        for (const { subscriber } of entries) {
          if (
            subscriber.artifact === artifact &&
            subscriber.login !== undefined &&
            (!subscriber.recheck || (yield* subscriber.recheck))
          ) {
            subscriber.send(event);
          }
        }
      });

    const remove = (entry: Entry) =>
      Effect.gen(function* removeEntry() {
        if (!entries.delete(entry)) {
          return;
        }
        const { artifact, login } = entry.subscriber;
        if (artifact !== undefined && login !== undefined) {
          yield* announce(artifact);
        }
      });

    /** The event that tells a client its replay cannot be trusted. It moves its cursor to `head`. */
    const resyncEvent = (artifact: string | undefined, head: number) =>
      Effect.map(now, (time): WireEvent => ({
        seq: head,
        time: isoOf(time),
        a: artifact ?? "",
        type: "resync",
        by: "",
        data: { head },
      }));

    /**
     * Replay the log past `since` up to the head this call captured, page by page. A cursor behind
     * the trim floor, a log that cannot be read, or more rows than `MAX_REPLAY` cannot be replayed
     * in full, so the subscriber gets one `resync` and follows from the head.
     */
    const replay = (since: number, subscriber: Subscriber) =>
      Effect.gen(function* replayRows() {
        const memo: Memo = new Map();
        const head = cursor;
        const resync = Effect.gen(function* tellResync() {
          subscriber.send(yield* resyncEvent(subscriber.artifact, head));
        });
        const floor = yield* Effect.option(source.floor);
        if (Option.isNone(floor) || since < floor.value) {
          return yield* resync;
        }
        let from = since;
        let scanned = 0;
        while (from < head) {
          const page = yield* Effect.option(source.since(from, PAGE, subscriber.artifact));
          if (Option.isNone(page)) {
            return yield* resync;
          }
          const rows = page.value.filter((row) => Number(row.seq) <= head);
          const last = rows.at(-1);
          if (last === undefined) {
            break;
          }
          const events = yield* collectRows(rows, subscriber.artifact, subscriber.authorize, memo);
          for (const event of events) {
            subscriber.send(event);
          }
          scanned += rows.length;
          from = Number(last.seq);
          if (from < head && scanned >= MAX_REPLAY) {
            return yield* resync;
          }
        }
      });

    const subscribe: ArtifactHub["subscribe"] = (subscriber, since) =>
      lock.withPermit(
        Effect.gen(function* join() {
          if (draining) {
            return undefined;
          }
          yield* pumpInner;
          if (since !== undefined) {
            yield* replay(Math.min(since, cursor), subscriber);
          }
          const entry: Entry = { subscriber };
          entries.add(entry);
          if (subscriber.artifact !== undefined && subscriber.login !== undefined) {
            yield* announce(subscriber.artifact);
          }
          return { unsubscribe: remove(entry) };
        }),
      );

    const read: ArtifactHub["read"] = (since, options) =>
      Effect.gen(function* readPast() {
        const memo: Memo = new Map();
        const floor = yield* Effect.option(source.floor);
        const page = yield* Effect.option(source.since(since, options.limit, options.artifact));
        if (Option.isNone(floor) || Option.isNone(page)) {
          // Do not move the cursor: the caller retries from where it was.
          return { events: [], nextSeq: since, failed: true };
        }
        if (since < floor.value) {
          const head = Math.max(since, cursor);
          return {
            events: [yield* resyncEvent(options.artifact, head)],
            nextSeq: head,
            failed: false,
          };
        }
        const rows = page.value;
        const events = yield* collectRows(rows, options.artifact, options.authorize, memo);
        const last = rows.at(-1);
        return {
          events,
          nextSeq: last === undefined ? Math.max(since, cursor) : Number(last.seq),
          failed: false,
        };
      });

    const wait: ArtifactHub["wait"] = (seq, millis) =>
      Effect.suspend(() => {
        if (draining || cursor > seq || millis <= 0) {
          return Effect.void;
        }
        const waiter = Deferred.makeUnsafe<void>();
        waiters.add(waiter);
        return Effect.race(Deferred.await(waiter), Effect.sleep(millis)).pipe(
          Effect.ensuring(Effect.sync(() => waiters.delete(waiter))),
        );
      });

    const recheckAll = Effect.gen(function* recheck() {
      for (const entry of entries) {
        const { recheck: check } = entry.subscriber;
        if (check === undefined) {
          continue;
        }
        if (!(yield* check)) {
          yield* remove(entry);
          entry.subscriber.revoke();
        }
      }
    });

    const drain: ArtifactHub["drain"] = (millis) =>
      Effect.gen(function* drainAll() {
        draining = true;
        const open = [...entries];
        entries.clear();
        yield* Effect.forEach(open, ({ subscriber }) => subscriber.close, {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.timeoutOption(Duration.millis(millis)));
        yield* wake;
      });

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* tick() {
          yield* Effect.sleep(TICK);
          yield* pump;
          if (entries.size === 0) {
            return;
          }
          const next = yield* quiet(source.epochs, epochs);
          if (next !== epochs) {
            epochs = next;
            yield* recheckAll;
          }
        }),
      ),
    );

    return {
      notify: pump,
      subscribe,
      read,
      wait,
      head: Effect.sync(() => cursor),
      here: hereList,
      recheckAll,
      drain,
      size: () => entries.size,
      draining: () => draining,
    };
  });
