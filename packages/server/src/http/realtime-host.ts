/**
 * The host side of the event hub: what the hub reads from the store, and the stream pool. The hub
 * lives in the server's scope, so its timer stops with the server.
 */
import { headSeq, makeHub, makeSsePool, readSince, trim, trimFloor } from "@pressbed/realtime";
import type { ArtifactHub, DocState, HubSource, SqlPort, SsePool } from "@pressbed/realtime";
import { Clock, Effect } from "effect";
import type { Scope } from "effect";
import type { StorageError } from "../store/errors.ts";
import type { StoreShape } from "../store/store.ts";

export interface RealtimeHost {
  readonly hub: ArtifactHub;
  readonly sse: SsePool;
}

interface EpochRow {
  readonly drafts: number | bigint | null;
  readonly total: number | bigint | null;
  readonly rbac: number | bigint | null;
}

/** The hub's view of the store. */
export const sourceOf = (store: StoreShape): HubSource<StorageError> => {
  const sql: SqlPort<StorageError> = store.db;
  return {
    head: headSeq(sql),
    since: (seq, limit, draftId) => readSince(sql, seq, limit, draftId),
    floor: trimFloor(sql),
    doc: (draftId, path) =>
      Effect.map(
        sql.get<{ readonly rev: number | bigint; readonly body: string }>(
          "SELECT rev, body FROM artifact_docs WHERE draft_id = ? AND path = ?",
          [draftId, path],
        ),
        (row): DocState | undefined =>
          row === undefined ? undefined : { rev: Number(row.rev), body: row.body },
      ),
    trim: Effect.flatMap(Clock.currentTimeMillis, (now) => trim(sql, now)),
    // Every epoch only grows, so their sum moves whenever any one of them does. The artifact count
    // catches a hard delete too: a draft that never bumped its epoch leaves the sum as it was.
    epochs: Effect.map(
      sql.get<EpochRow>(
        `SELECT (SELECT SUM(revocation_epoch) FROM drafts) AS drafts,
                (SELECT COUNT(*) FROM drafts) AS total,
                (SELECT epoch FROM global_epochs WHERE name = 'rbac_epoch') AS rbac`,
      ),
      (row) => `${row?.drafts ?? 0}:${row?.total ?? 0}:${row?.rbac ?? 0}`,
    ),
  };
};

export const makeRealtimeHost = (
  store: StoreShape,
): Effect.Effect<RealtimeHost, StorageError, Scope.Scope> =>
  Effect.gen(function* realtimeHost() {
    const hub = yield* makeHub(sourceOf(store), Clock.currentTimeMillis);
    return { hub, sse: makeSsePool() };
  });
