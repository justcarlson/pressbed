/**
 * Document rows for the cartridges that own a system namespace (`_comments/`, `_chats/`). They
 * share the generic writer's row, counter, search-index and event handling, so a comment or a chat
 * counts against the same limits as any other document.
 */
import { Clock, Effect, Option, Schema } from "effect";

import { dropRow, storeRow } from "./docs.ts";
import type { DocRow } from "./docs.ts";
import { ArtifactHost } from "./ports.ts";

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** One stored document with its body decoded. */
export interface StoredDoc {
  readonly path: string;
  readonly rev: number;
  readonly value: unknown;
  readonly by: string | null;
  readonly time: string;
}

const stored = (row: DocRow): StoredDoc => ({
  path: row.path,
  rev: row.rev,
  value: Option.getOrElse(decodeBody(row.body), () => null),
  by: row.updated_by,
  time: row.updated_at,
});

const COLUMNS = "path, rev, body, size_bytes, updated_by, updated_at";

/** One document of an artifact, by its full path. */
export const readDoc = Effect.fn("artifact.docStore.read")(function* readDoc(
  id: string,
  path: string,
) {
  const host = yield* ArtifactHost;
  const row = yield* host.sql.get<DocRow>(
    `SELECT ${COLUMNS} FROM artifact_docs WHERE draft_id = ? AND path = ?`,
    [id, path],
  );
  return row === undefined ? undefined : stored(row);
});

/** Every document under a path prefix, oldest path first. */
export const readDocs = Effect.fn("artifact.docStore.list")(function* readDocs(
  id: string,
  prefix: string,
) {
  const host = yield* ArtifactHost;
  const rows = yield* host.sql.all<DocRow>(
    `SELECT ${COLUMNS} FROM artifact_docs
     WHERE draft_id = ? AND substr(path, 1, ?) = ? ORDER BY path`,
    [id, prefix.length, prefix],
  );
  return rows.map(stored);
});

/**
 * Read, check and write one document in one transaction. `compute` sees the stored document and
 * the write time; it returns the new body or fails, and a failure writes nothing.
 */
export const mutateDoc = Effect.fn("artifact.docStore.mutate")(function* mutateDoc<A, E>(
  id: string,
  path: string,
  compute: (
    prev: StoredDoc | undefined,
    now: string,
  ) => Effect.Effect<{ readonly value: unknown; readonly result: A }, E>,
) {
  const host = yield* ArtifactHost;
  const { sql, caller } = host;
  const nowMs = yield* Clock.currentTimeMillis;
  return yield* sql.tx(
    Effect.gen(function* write() {
      const row = yield* sql.get<DocRow>(
        `SELECT ${COLUMNS} FROM artifact_docs WHERE draft_id = ? AND path = ?`,
        [id, path],
      );
      const next = yield* compute(
        row === undefined ? undefined : stored(row),
        new Date(nowMs).toISOString(),
      );
      const meta = yield* storeRow(
        sql,
        { id, path, actor: caller.principal, nowMs },
        row,
        next.value,
      );
      return { rev: meta.rev, result: next.result };
    }),
  );
});

/** Delete one document in one transaction, after `guard` has judged the stored one. */
export const removeDoc = Effect.fn("artifact.docStore.remove")(function* removeDoc<E>(
  id: string,
  path: string,
  guard: (prev: StoredDoc) => Effect.Effect<void, E>,
) {
  const host = yield* ArtifactHost;
  const { sql, caller } = host;
  const nowMs = yield* Clock.currentTimeMillis;
  return yield* sql.tx(
    Effect.gen(function* remove() {
      const row = yield* sql.get<DocRow>(
        `SELECT ${COLUMNS} FROM artifact_docs WHERE draft_id = ? AND path = ?`,
        [id, path],
      );
      if (row === undefined) {
        return false;
      }
      yield* guard(stored(row));
      yield* dropRow(sql, { id, path, actor: caller.principal, nowMs }, row);
      return true;
    }),
  );
});
