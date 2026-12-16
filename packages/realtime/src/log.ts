/** The event log: `artifact_events` rows, read by cursor and trimmed in amortised batches. */
import { Effect } from "effect";

import type { LogRow } from "./events.ts";

export type Param = string | number | bigint | null | Uint8Array;

/** The SQL the log needs. The host's own error type passes through unchanged. */
export interface SqlPort<E> {
  readonly all: <Row extends object>(
    sql: string,
    params?: ReadonlyArray<Param>,
  ) => Effect.Effect<ReadonlyArray<Row>, E>;
  readonly get: <Row extends object>(
    sql: string,
    params?: ReadonlyArray<Param>,
  ) => Effect.Effect<Row | undefined, E>;
  readonly run: (sql: string, params?: ReadonlyArray<Param>) => Effect.Effect<unknown, E>;
}

export const MAX_EVENTS_PER_ARTIFACT = 5_000;
export const MAX_EVENTS_TOTAL = 500_000;
export const EVENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Trim once per this many writes. */
export const TRIM_EVERY = 256;

export interface NewEvent {
  readonly draftId: string;
  readonly kind: string;
  readonly path: string | null;
  readonly actor: string;
  readonly payload: string | null;
  readonly nowMs: number;
}

export const appendEvent = <E>(db: SqlPort<E>, event: NewEvent) =>
  db.run(
    `INSERT INTO artifact_events (draft_id, kind, path, actor, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [event.draftId, event.kind, event.path, event.actor, event.payload, event.nowMs],
  );

/** Rows past a cursor, oldest first. With `draftId` only that artifact's rows, by its own index. */
export const readSince = <E>(db: SqlPort<E>, seq: number, limit: number, draftId?: string) =>
  draftId === undefined
    ? db.all<LogRow>(
        `SELECT seq, draft_id, kind, path, actor, payload_json, created_at FROM artifact_events
         WHERE seq > ? ORDER BY seq LIMIT ?`,
        [seq, limit],
      )
    : db.all<LogRow>(
        `SELECT seq, draft_id, kind, path, actor, payload_json, created_at FROM artifact_events
         WHERE draft_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
        [draftId, seq, limit],
      );

const FLOOR_KEY = "events_floor";

/**
 * The newest sequence a trim removed, or 0 when none ran. A cursor below it may have missed rows,
 * so the client must reload its state instead of trusting the replay.
 */
export const trimFloor = <E>(db: SqlPort<E>) =>
  Effect.map(
    db.get<{ readonly value: string }>("SELECT value FROM artifact_meta WHERE key = ?", [
      FLOOR_KEY,
    ]),
    (row) => (row === undefined ? 0 : Number(row.value) || 0),
  );

/**
 * The newest sequence ever issued. `sqlite_sequence` never goes back, even when a trim removes the
 * newest rows, so a cursor never points past the log's future.
 */
export const headSeq = <E>(db: SqlPort<E>) =>
  Effect.map(
    db.get<{ readonly seq: number }>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'artifact_events'",
    ),
    (row) => (row === undefined ? 0 : Number(row.seq)),
  );

/** The oldest sequence still held, or `undefined` when the log is empty. */
export const tailSeq = <E>(db: SqlPort<E>) =>
  Effect.map(
    db.get<{ readonly seq: number | null }>("SELECT MIN(seq) AS seq FROM artifact_events"),
    (row) => (row?.seq === null || row?.seq === undefined ? undefined : Number(row.seq)),
  );

interface Removed {
  readonly seq: number;
}

const newest = (rows: ReadonlyArray<Removed>): number =>
  rows.reduce((top, row) => Math.max(top, Number(row.seq)), 0);

/**
 * Remove old rows: past 7 days, past 5k for one artifact, past 500k overall. The newest sequence
 * removed is kept as the trim floor, so a late reader learns that it missed rows.
 */
export const trim = <E>(db: SqlPort<E>, nowMs: number) =>
  Effect.gen(function* trimLog() {
    let lost = newest(
      yield* db.all<Removed>("DELETE FROM artifact_events WHERE created_at < ? RETURNING seq", [
        nowMs - EVENT_MAX_AGE_MS,
      ]),
    );
    const crowded = yield* db.all<{ readonly draft_id: string }>(
      "SELECT draft_id FROM artifact_events GROUP BY draft_id HAVING COUNT(*) > ?",
      [MAX_EVENTS_PER_ARTIFACT],
    );
    for (const { draft_id } of crowded) {
      lost = Math.max(
        lost,
        newest(
          yield* db.all<Removed>(
            `DELETE FROM artifact_events WHERE draft_id = ? AND seq <=
               (SELECT seq FROM artifact_events WHERE draft_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)
             RETURNING seq`,
            [draft_id, draft_id, MAX_EVENTS_PER_ARTIFACT],
          ),
        ),
      );
    }
    lost = Math.max(
      lost,
      newest(
        yield* db.all<Removed>(
          `DELETE FROM artifact_events WHERE seq <=
             (SELECT seq FROM artifact_events ORDER BY seq DESC LIMIT 1 OFFSET ?)
           RETURNING seq`,
          [MAX_EVENTS_TOTAL],
        ),
      ),
    );
    if (lost > (yield* trimFloor(db))) {
      yield* db.run("INSERT OR REPLACE INTO artifact_meta (key, value) VALUES (?, ?)", [
        FLOOR_KEY,
        String(lost),
      ]);
    }
  });

/** Counts writes and says when a trim is due: once per `TRIM_EVERY` writes, however they batch. */
export const makeTrimClock = (every: number = TRIM_EVERY) => {
  let pending = 0;
  return {
    /** Note `count` new writes; true when a trim is due. */
    note: (count: number): boolean => {
      pending += count;
      if (pending < every) {
        return false;
      }
      pending = 0;
      return true;
    },
  };
};
