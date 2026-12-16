/** Versioned key-value documents on one artifact: get, list, put, patch, delete. */
import { Clock, Effect, Option, Schema } from "effect";

import { can, invalid, requireView, utf8Size } from "./access.ts";
import type { Role } from "./access.ts";
import { parseDocPath, isPrivatePath, ruleFor } from "./doc-path.ts";
import type { DocPath } from "./doc-path.ts";
import { ArtifactConflict, ArtifactForbidden, ArtifactLimit, ArtifactNotFound } from "./errors.ts";
import { ArtifactHost } from "./ports.ts";
import type { Access, Caller, Sql } from "./ports.ts";
import { checkChat, checkComment, deleteProblem } from "./system-docs.ts";
import type { Judge, Problem } from "./system-docs.ts";

export const MAX_DOC_BYTES = 1024 * 1024;
export const MAX_DOCS = 20_000;
export const MAX_DOC_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_LIST_LIMIT = 1000;
const MAX_LIST_LIMIT = 5000;

interface DocRow {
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

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const bodyValue = (body: string): unknown => Option.getOrElse(decodeBody(body), () => null);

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
export const reindexDoc = (sql: Sql, id: string, path: string, body: string | undefined) =>
  isPrivatePath(path)
    ? Effect.void
    : sql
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

const problemOf = (problem: Problem) =>
  problem.forbidden
    ? new ArtifactForbidden({ message: problem.message })
    : invalid(problem.message);

const checkIfMatch = (ifMatch: number | undefined, existing: DocRow | undefined) => {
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

const docMeta = (path: string, rev: number, size: number, by: string | null, time: string) => ({
  path,
  rev,
  size,
  by,
  time,
});

export const docGet = Effect.fn("artifact.doc.get")(function* docGet(input: {
  readonly ref: string;
  readonly path: string;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireView(input.ref);
  const doc = yield* parsePath(input.path);
  yield* authorize(access, doc, "read", host.caller);
  const row = yield* host.sql.get<DocRow>(
    `SELECT path, rev, body, size_bytes, updated_by, updated_at FROM artifact_docs
     WHERE draft_id = ? AND path = ?`,
    [access.artifact.id, doc.path],
  );
  if (row === undefined) {
    return yield* new ArtifactNotFound({ message: "Document not found." });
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
  const rows = yield* host.sql.all<Omit<DocRow, "body">>(
    `SELECT path, rev, size_bytes, updated_by, updated_at FROM artifact_docs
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
    const nowMs = yield* Clock.currentTimeMillis;
    const now = new Date(nowMs).toISOString();
    const id = access.artifact.id;
    const { sql, caller } = host;
    const judge: Judge = {
      principal: caller.principal,
      thread: caller.thread,
      edit: access.edit,
      now,
    };

    const meta = yield* sql.tx(
      Effect.gen(function* write() {
        const existing = yield* sql.get<DocRow>(
          `SELECT path, rev, body, size_bytes, updated_by, updated_at FROM artifact_docs
           WHERE draft_id = ? AND path = ?`,
          [id, doc.path],
        );
        yield* checkIfMatch(input.ifMatch, existing);

        const prev = existing === undefined ? undefined : bodyValue(existing.body);
        let value = input.data;
        if (mode === "patch" && existing !== undefined) {
          if (!isRecord(prev) || !isRecord(input.data)) {
            return yield* invalid("A patch merges a JSON object into a JSON object.");
          }
          value = { ...prev, ...input.data };
        }
        if (doc.kind === "comment" || doc.kind === "chat") {
          const verdict = (doc.kind === "comment" ? checkComment : checkChat)(
            value,
            isRecord(prev) ? prev : undefined,
            judge,
          );
          if (!verdict.ok) {
            return yield* problemOf(verdict.problem);
          }
          value = verdict.value;
        }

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
          [id, doc.path, rev, body, size, caller.principal, now],
        );
        yield* reindexDoc(sql, id, doc.path, body);
        yield* saveState(sql, id, { seq, count, bytes }, nowMs);
        yield* logEvent(
          sql,
          id,
          { kind: "doc.put", path: doc.path, actor: caller.principal, payload: `{"rev":${rev}}` },
          nowMs,
        );
        return docMeta(doc.path, rev, size, caller.principal, now);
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
  if (doc.kind === "comment" || doc.kind === "chat") {
    const problem = deleteProblem(doc.kind, {
      principal: host.caller.principal,
      thread: host.caller.thread,
      edit: access.edit,
      now: "",
    });
    if (problem !== undefined) {
      return yield* problemOf(problem);
    }
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const id = access.artifact.id;
  const { sql, caller } = host;
  const deleted = yield* sql.tx(
    Effect.gen(function* remove() {
      const existing = yield* sql.get<DocRow>(
        `SELECT path, rev, body, size_bytes, updated_by, updated_at FROM artifact_docs
         WHERE draft_id = ? AND path = ?`,
        [id, doc.path],
      );
      yield* checkIfMatch(input.ifMatch, existing);
      if (existing === undefined) {
        return false;
      }
      const state = yield* readState(sql, id);
      yield* sql.run("DELETE FROM artifact_docs WHERE draft_id = ? AND path = ?", [id, doc.path]);
      yield* reindexDoc(sql, id, doc.path, undefined);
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
      yield* logEvent(
        sql,
        id,
        { kind: "doc.delete", path: doc.path, actor: caller.principal, payload: null },
        nowMs,
      );
      return true;
    }),
  );
  return { deleted };
});
