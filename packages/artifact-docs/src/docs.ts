/** Versioned key-value documents on one artifact: get, list, put, patch, delete. */
import { Clock, Effect, Option, Schema } from "effect";

import { can, invalid, requireView, utf8Size } from "./access.ts";
import type { Role } from "./access.ts";
import { parseDocPath, isPrivatePath, ruleFor } from "./doc-path.ts";
import type { DocPath } from "./doc-path.ts";
import { ArtifactConflict, ArtifactForbidden, ArtifactLimit, ArtifactNotFound } from "./errors.ts";
import { reindexPrompt } from "./prompt-index.ts";
import { ArtifactHost } from "./ports.ts";
import type { Access, Caller, Sql } from "./ports.ts";

export const MAX_DOC_BYTES = 1024 * 1024;
export const MAX_DOCS = 20_000;
export const MAX_DOC_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_LIST_LIMIT = 1000;
const MAX_LIST_LIMIT = 5000;

export interface DocRow {
  readonly path: string;
  readonly rev: number;
  readonly body: string;
  readonly size_bytes: number;
  readonly updated_by: string | null;
  readonly updated_at: string;
}

interface StateRow {
  readonly doc_seq: number;
  readonly doc_count: number;
  readonly doc_bytes: number;
}

export const DOC_COLUMNS = "path, rev, body, size_bytes, updated_by, updated_at";

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const bodyValue = (body: string): unknown => Option.getOrElse(decodeBody(body), () => null);

/** Read one stored document row by its full path. */
export const readDocRow = (sql: Sql, id: string, path: string) =>
  sql.get<DocRow>(`SELECT ${DOC_COLUMNS} FROM artifact_docs WHERE draft_id = ? AND path = ?`, [
    id,
    path,
  ]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const readState = (sql: Sql, id: string) =>
  sql
    .get<StateRow>("SELECT doc_seq, doc_count, doc_bytes FROM artifact_state WHERE draft_id = ?", [
      id,
    ])
    .pipe(Effect.map((row) => row ?? { doc_seq: 0, doc_count: 0, doc_bytes: 0 }));

export const saveState = (
  sql: Sql,
  id: string,
  state: { readonly seq: number; readonly count: number; readonly bytes: number },
  nowMs: number,
) =>
  sql.run(
    `INSERT INTO artifact_state (draft_id, doc_seq, doc_count, doc_bytes, dirty_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (draft_id) DO UPDATE SET doc_seq = excluded.doc_seq,
       doc_count = excluded.doc_count, doc_bytes = excluded.doc_bytes, dirty_at = excluded.dirty_at`,
    [id, state.seq, state.count, state.bytes, nowMs],
  );

/** The search index holds shared documents only: never `_*` or `users/*`. */
export const reindexDoc = Effect.fnUntraced(function* (
  sql: Sql,
  id: string,
  path: string,
  body: string | undefined,
) {
  if (isPrivatePath(path)) return;
  if (path === "prompt") {
    const draft = yield* sql.get(
      "SELECT 1 FROM drafts WHERE draft_id=? AND artifact_type='prompt'",
      [id],
    );
    if (draft !== undefined) return yield* reindexPrompt(sql.run, id);
  }
  yield* sql
    .run("DELETE FROM artifact_search WHERE draft_id = ? AND path = ?", [id, path])
    .pipe(
      Effect.andThen(
        body === undefined
          ? Effect.void
          : sql.run("INSERT INTO artifact_search (draft_id, path, body) VALUES (?, ?, ?)", [
              id,
              path,
              body,
            ]),
      ),
    );
});

export const logEvent = (
  sql: Sql,
  id: string,
  event: {
    readonly kind: string;
    readonly path: string | null;
    readonly actor: string;
    readonly payload: string | null;
  },
  nowMs: number,
) =>
  sql.run(
    `INSERT INTO artifact_events (draft_id, kind, path, actor, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, event.kind, event.path, event.actor, event.payload, nowMs],
  );

const parsePath = (path: string) => {
  const parsed = parseDocPath(path);
  return parsed.ok ? Effect.succeed(parsed.value) : Effect.fail(invalid(parsed.reason));
};

const authorize = (access: Access, doc: DocPath, mode: "read" | "write", caller: Caller) => {
  const rule = ruleFor(doc);
  const role: Role = mode === "read" ? rule.read : rule.write;
  if (!can(access, role)) {
    return Effect.fail(new ArtifactForbidden({ message: `This path needs the ${role} role.` }));
  }
  if (rule.ownOnly && doc.principal !== caller.principal) {
    return Effect.fail(new ArtifactForbidden({ message: "This path belongs to another account." }));
  }
  return Effect.void;
};

/**
 * A chat is its owner's alone, as `@pressbed/agent-chat` enforces it: an agent thread or a turn
 * token never reads one through the generic capabilities, and any other caller reads only a chat
 * it owns. A body that does not name its owner is unreadable.
 */
const mayReadChat = (caller: Caller, body: string): boolean => {
  if (caller.scope === "turn" || caller.thread !== undefined) {
    return false;
  }
  const value = bodyValue(body);
  return isRecord(value) && value["owner"] === caller.principal;
};

/** Only the owning capabilities maintain comment chains, chat ownership and prompt versions. */
const refuseSystem = (access: Access, doc: DocPath) => {
  if (access.artifact.type === "prompt" && doc.path === "prompt") {
    return Effect.fail(
      new ArtifactForbidden({ message: "Use the prompt tools to change a prompt template." }),
    );
  }
  return doc.kind === "comment" || doc.kind === "chat"
    ? Effect.fail(
        new ArtifactForbidden({
          message: "Comments and chats are written through their own capabilities.",
        }),
      )
    : Effect.void;
};

export const checkIfMatch = (ifMatch: number | undefined, existing: DocRow | undefined) => {
  const actual = existing?.rev ?? 0;
  return ifMatch === undefined || ifMatch === actual
    ? Effect.void
    : Effect.fail(
        new ArtifactConflict({
          message: `The document is at revision ${actual}, not ${ifMatch}.`,
          rev: actual,
        }),
      );
};

export const docMeta = (
  path: string,
  rev: number,
  size: number,
  by: string | null,
  time: string,
) => ({
  path,
  rev,
  size,
  by,
  time,
});

interface RowTarget {
  readonly id: string;
  readonly path: string;
  readonly actor: string;
  readonly nowMs: number;
}

/**
 * Upsert one document row, its counters and its event. Call it inside `sql.tx`, with the row read
 * in that same transaction.
 */
export const storeRow = Effect.fn("artifact.doc.store")(function* storeRow(
  sql: Sql,
  target: RowTarget,
  existing: Pick<DocRow, "rev" | "size_bytes"> | undefined,
  value: unknown,
) {
  const { id, path, actor, nowMs } = target;
  const now = new Date(nowMs).toISOString();
  const body = JSON.stringify(value);
  const size = utf8Size(body);
  if (size > MAX_DOC_BYTES) {
    return yield* new ArtifactLimit({
      message: `A document holds at most ${MAX_DOC_BYTES} bytes.`,
    });
  }
  const state = yield* readState(sql, id);
  const count = state.doc_count + (existing === undefined ? 1 : 0);
  const bytes = state.doc_bytes - (existing?.size_bytes ?? 0) + size;
  if (count > MAX_DOCS) {
    return yield* new ArtifactLimit({
      message: `An artifact holds at most ${MAX_DOCS} documents.`,
    });
  }
  if (bytes > MAX_DOC_TOTAL_BYTES) {
    return yield* new ArtifactLimit({
      message: `An artifact's documents hold at most ${MAX_DOC_TOTAL_BYTES} bytes.`,
    });
  }
  const seq = state.doc_seq + 1;
  // A document's revision never exceeds `doc_seq`, so a re-created path gets a new revision.
  const rev = existing === undefined ? seq : existing.rev + 1;
  yield* sql.run(
    `INSERT INTO artifact_docs (draft_id, path, rev, body, size_bytes, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (draft_id, path) DO UPDATE SET rev = excluded.rev, body = excluded.body,
       size_bytes = excluded.size_bytes, updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    [id, path, rev, body, size, actor, now],
  );
  yield* reindexDoc(sql, id, path, body);
  yield* saveState(sql, id, { seq, count, bytes }, nowMs);
  yield* logEvent(sql, id, { kind: "doc.put", path, actor, payload: `{"rev":${rev}}` }, nowMs);
  return docMeta(path, rev, size, actor, now);
});

/** Delete one document row with its counters and event. Call it inside `sql.tx`. */
export const dropRow = Effect.fn("artifact.doc.drop")(function* dropRow(
  sql: Sql,
  target: RowTarget,
  existing: Pick<DocRow, "size_bytes">,
) {
  const { id, path, actor, nowMs } = target;
  const state = yield* readState(sql, id);
  yield* sql.run("DELETE FROM artifact_docs WHERE draft_id = ? AND path = ?", [id, path]);
  yield* reindexDoc(sql, id, path, undefined);
  yield* saveState(
    sql,
    id,
    {
      seq: state.doc_seq + 1,
      count: Math.max(state.doc_count - 1, 0),
      bytes: Math.max(state.doc_bytes - existing.size_bytes, 0),
    },
    nowMs,
  );
  yield* logEvent(sql, id, { kind: "doc.delete", path, actor, payload: null }, nowMs);
});

export const docGet = Effect.fn("artifact.doc.get")(function* docGet(input: {
  readonly ref: string;
  readonly path: string;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireView(input.ref);
  const doc = yield* parsePath(input.path);
  yield* authorize(access, doc, "read", host.caller);
  const row = yield* readDocRow(host.sql, access.artifact.id, doc.path);
  if (row === undefined) {
    return yield* new ArtifactNotFound({ message: "Document not found." });
  }
  if (doc.kind === "chat" && !mayReadChat(host.caller, row.body)) {
    return yield* new ArtifactForbidden({ message: "Chats belong to the artifact's owner." });
  }
  return {
    doc: {
      ...docMeta(row.path, row.rev, row.size_bytes, row.updated_by, row.updated_at),
      data: bodyValue(row.body),
    },
  };
});

export const docList = Effect.fn("artifact.doc.list")(function* docList(input: {
  readonly ref: string;
  readonly prefix?: string | undefined;
  readonly limit?: number | undefined;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireView(input.ref);
  const prefix = input.prefix ?? "";
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
  const id = access.artifact.id;
  const rows = yield* host.sql.all<Omit<DocRow, "body"> & { readonly body: string | null }>(
    `SELECT path, rev, size_bytes, updated_by, updated_at, CASE WHEN substr(path, 1, 7) = '_chats/' THEN body END AS body
     FROM artifact_docs
     WHERE draft_id = ? AND substr(path, 1, ?) = ? ORDER BY path`,
    [id, prefix.length, prefix],
  );
  const state = yield* readState(host.sql, id);
  const readable = rows.filter((row) => {
    const parsed = parseDocPath(row.path);
    if (!parsed.ok) {
      return false;
    }
    const rule = ruleFor(parsed.value);
    if (parsed.value.kind === "chat" && !mayReadChat(host.caller, row.body ?? "")) {
      return false;
    }
    return (
      can(access, rule.read) && (!rule.ownOnly || parsed.value.principal === host.caller.principal)
    );
  });
  return {
    seq: state.doc_seq,
    count: state.doc_count,
    bytes: state.doc_bytes,
    docs: readable
      .slice(0, limit)
      .map((row) => docMeta(row.path, row.rev, row.size_bytes, row.updated_by, row.updated_at)),
  };
});

interface WriteInput {
  readonly ref: string;
  readonly path: string;
  readonly data: unknown;
  readonly ifMatch?: number | undefined;
}

const writeDoc = (mode: "put" | "patch") =>
  Effect.fn(`artifact.doc.${mode}`)(function* writeDoc(input: WriteInput) {
    const host = yield* ArtifactHost;
    const access = yield* requireView(input.ref);
    const doc = yield* parsePath(input.path);
    yield* authorize(access, doc, "write", host.caller);
    if (input.data === undefined) {
      return yield* invalid("A document needs data.");
    }
    yield* refuseSystem(access, doc);
    const nowMs = yield* Clock.currentTimeMillis;
    const id = access.artifact.id;
    const { sql, caller } = host;

    const meta = yield* sql.tx(
      Effect.gen(function* write() {
        const existing = yield* readDocRow(sql, id, doc.path);
        yield* checkIfMatch(input.ifMatch, existing);

        const prev = existing === undefined ? undefined : bodyValue(existing.body);
        let value = input.data;
        if (mode === "patch" && existing !== undefined) {
          if (!isRecord(prev) || !isRecord(input.data)) {
            return yield* invalid("A patch merges a JSON object into a JSON object.");
          }
          value = { ...prev, ...input.data };
        }
        return yield* storeRow(
          sql,
          { id, path: doc.path, actor: caller.principal, nowMs },
          existing,
          value,
        );
      }),
    );
    return { doc: meta };
  });

export const docPut = writeDoc("put");
export const docPatch = writeDoc("patch");

export const docDelete = Effect.fn("artifact.doc.delete")(function* docDelete(input: {
  readonly ref: string;
  readonly path: string;
  readonly ifMatch?: number | undefined;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireView(input.ref);
  const doc = yield* parsePath(input.path);
  yield* authorize(access, doc, "write", host.caller);
  yield* refuseSystem(access, doc);
  const nowMs = yield* Clock.currentTimeMillis;
  const id = access.artifact.id;
  const { sql, caller } = host;
  const deleted = yield* sql.tx(
    Effect.gen(function* remove() {
      const existing = yield* readDocRow(sql, id, doc.path);
      yield* checkIfMatch(input.ifMatch, existing);
      if (existing === undefined) {
        return false;
      }
      yield* dropRow(sql, { id, path: doc.path, actor: caller.principal, nowMs }, existing);
      return true;
    }),
  );
  return { deleted };
});
