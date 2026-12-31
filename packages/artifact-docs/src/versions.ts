/** Versioned files: list, read, commit (with restore and copy) and document checkpoints. */
import { createHash } from "node:crypto";
import { Buffer, isUtf8 } from "node:buffer";

import { Clock, Effect, Option, Schema } from "effect";

import { invalid, requireRole, requireView, utf8Size } from "./access.ts";
import {
  logEvent,
  MAX_DOCS,
  MAX_DOC_BYTES,
  MAX_DOC_TOTAL_BYTES,
  readState,
  reindexDoc,
  saveState,
} from "./docs.ts";
import { parseDocPath, PRIVATE_PATH_SQL, SHARED_PATH_SQL } from "./doc-path.ts";
import { ArtifactConflict, ArtifactFault, ArtifactLimit, ArtifactNotFound } from "./errors.ts";
import {
  MAX_FILE_BYTES,
  MAX_FILES,
  parseLayer,
  resolveFiles,
  safePath,
  SNAPSHOT_PREFIX,
  viewVersion,
} from "./files.ts";
import { ArtifactHost } from "./ports.ts";
import type { Artifact, FileMeta, NewBlob, Sql, VersionInfo } from "./ports.ts";

const MAX_CAPS = 32;
const CAP_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 500;

/** Restore deletes the shared documents only: never `_*` (comments, chats) or `users/*`. */
const RESTORE_DELETE_SQL = `DELETE FROM artifact_docs WHERE draft_id = ? AND ${SHARED_PATH_SQL}`;

const Chunk = Schema.Struct({
  v: Schema.Literal(1),
  docs: Schema.Array(Schema.Struct({ path: Schema.String, body: Schema.String })),
});
const decodeChunk = Schema.decodeUnknownOption(Schema.fromJsonString(Chunk));

/** The bytes of an empty chunk: every chunk is this plus its rows and the commas between them. */
const EMPTY_CHUNK_BYTES = utf8Size(JSON.stringify({ v: 1, docs: [] }));

/** Split documents into JSON chunks that are each at most `limit` bytes, wrapper and commas included. */
export const chunkDocs = (
  rows: ReadonlyArray<{ readonly path: string; readonly rev: number; readonly body: string }>,
  limit: number = MAX_CHUNK_BYTES,
): ReadonlyArray<string> => {
  const chunks: Array<string> = [];
  let current: Array<{ path: string; rev: number; body: string }> = [];
  let bytes = EMPTY_CHUNK_BYTES;
  for (const row of rows) {
    const entry = { path: row.path, rev: row.rev, body: row.body };
    const size = utf8Size(JSON.stringify(entry));
    const added = (current.length > 0 ? 1 : 0) + size;
    if (current.length > 0 && bytes + added > limit) {
      chunks.push(JSON.stringify({ v: 1, docs: current }));
      current = [];
      bytes = EMPTY_CHUNK_BYTES;
    }
    bytes += (current.length > 0 ? 1 : 0) + size;
    current.push(entry);
  }
  chunks.push(JSON.stringify({ v: 1, docs: current }));
  return chunks;
};

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const sameFiles = (
  left: Readonly<Record<string, FileMeta>>,
  right: Readonly<Record<string, FileMeta>>,
): boolean => {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => left[key]?.sha256 === right[key]?.sha256)
  );
};

const normalizeCaps = (caps: ReadonlyArray<string>) => {
  const unique = [...new Set(caps.map((cap) => cap.trim()).filter((cap) => cap !== ""))];
  return unique.length > MAX_CAPS || unique.some((cap) => !CAP_RE.test(cap))
    ? Effect.fail(invalid(`Caps are at most ${MAX_CAPS} names of letters, digits and ._:-`))
    : Effect.succeed(unique);
};

export const artifactVersions = Effect.fn("artifact.versions")(function* artifactVersions(input: {
  readonly ref: string;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireView(input.ref);
  const versions = yield* host.files.versions(access.artifact.id);
  return {
    head: access.artifact.head,
    versions: [...versions]
      .sort((left, right) => left.n - right.n)
      .map((version) => viewVersion(version, access.edit)),
  };
});

export const readFile = Effect.fn("artifact.readFile")(function* readFile(input: {
  readonly ref: string;
  readonly path: string;
  readonly version?: number | undefined;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireView(input.ref);
  const { artifact } = access;
  if (!safePath(input.path)) {
    return yield* new ArtifactNotFound({ message: "File not found." });
  }
  const asked = input.version;
  const version =
    asked !== undefined && asked > 0 && asked <= artifact.head ? asked : artifact.head;
  const resolved = yield* resolveFiles(artifact, version);
  const meta = resolved.files[input.path];
  if (meta === undefined) {
    return yield* new ArtifactNotFound({ message: "File not found." });
  }
  const bytes = yield* host.files.readBlob(meta.sha256);
  if (bytes === undefined) {
    return yield* new ArtifactNotFound({ message: "File not found." });
  }
  const text = isUtf8(bytes);
  return {
    path: input.path,
    version,
    size: meta.size,
    sha256: meta.sha256,
    encoding: text ? ("utf8" as const) : ("base64" as const),
    content: text ? new TextDecoder().decode(bytes) : Buffer.from(bytes).toString("base64"),
  };
});

interface CopySource {
  readonly dest: string;
  readonly meta: FileMeta;
}

/** `dest=ID[@N]:path`: a file of another artifact the caller may view. */
const readCopy = Effect.fn("artifact.copy")(function* readCopy(entry: string) {
  const host = yield* ArtifactHost;
  const bad = () => invalid(`Bad copy ${entry}: use dest=ID[@N]:path`);
  const eq = entry.indexOf("=");
  const colon = entry.indexOf(":", eq + 1);
  if (eq < 1 || colon < 0) {
    return yield* bad();
  }
  const dest = entry.slice(0, eq);
  const layer = parseLayer(entry.slice(eq + 1, colon));
  const from = entry.slice(colon + 1);
  if (layer === undefined || !safePath(dest) || !safePath(from)) {
    return yield* bad();
  }
  const source = yield* host.access(layer.ref);
  if (source === undefined || !source.view) {
    return yield* bad();
  }
  const head = source.artifact.head;
  const version = layer.n > 0 && layer.n <= head ? layer.n : head;
  const resolved = yield* resolveFiles(source.artifact, version);
  const meta = resolved.files[from];
  if (meta === undefined) {
    return yield* invalid(`Nothing to copy at ${from}.`);
  }
  return { dest, meta } satisfies CopySource;
});

const fileBytes = (path: string, value: string | { readonly base64: string }) => {
  if (typeof value === "string") {
    return Effect.succeed(new TextEncoder().encode(value));
  }
  return value.base64.length % 4 === 0 && BASE64_RE.test(value.base64)
    ? Effect.succeed(new Uint8Array(Buffer.from(value.base64, "base64")))
    : Effect.fail(invalid(`${path} is not valid base64.`));
};

interface SnapshotDoc {
  readonly path: string;
  readonly body: string;
}

/** The documents a version's checkpoint holds. Anything but a shared document is dropped. */
const loadSnapshot = Effect.fn("artifact.snapshot")(function* loadSnapshot(version: VersionInfo) {
  const host = yield* ArtifactHost;
  const names = Object.keys(version.files)
    .filter((path) => path.startsWith(`${SNAPSHOT_PREFIX}docs-`) && path.endsWith(".json"))
    .sort();
  if (names.length === 0) {
    return yield* invalid(`Version ${version.n} has no document checkpoint.`);
  }
  const docs: Array<SnapshotDoc> = [];
  for (const name of names) {
    const meta = version.files[name];
    const bytes = meta === undefined ? undefined : yield* host.files.readBlob(meta.sha256);
    if (bytes === undefined) {
      return yield* new ArtifactFault({ message: `Checkpoint file ${name} is missing.` });
    }
    const chunk = decodeChunk(new TextDecoder().decode(bytes));
    if (Option.isNone(chunk)) {
      return yield* invalid(`Checkpoint file ${name} is not a document snapshot.`);
    }
    for (const doc of chunk.value.docs) {
      const parsed = parseDocPath(doc.path);
      if (parsed.ok && parsed.value.kind === "plain" && utf8Size(doc.body) <= MAX_DOC_BYTES) {
        docs.push(doc);
      }
    }
  }
  return docs;
});

const privateStats = (sql: Sql, id: string) =>
  sql.get<{ readonly n: number; readonly bytes: number }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM artifact_docs
     WHERE draft_id = ? AND ${PRIVATE_PATH_SQL}`,
    [id],
  );

/** Replace the shared documents with a snapshot and keep comments, chats and per-user documents. */
const restoreDocs = (
  sql: Sql,
  id: string,
  docs: ReadonlyArray<SnapshotDoc>,
  actor: string,
  nowMs: number,
) =>
  sql.tx(
    Effect.gen(function* restore() {
      const state = yield* readState(sql, id);
      const now = new Date(nowMs).toISOString();
      yield* sql.run(RESTORE_DELETE_SQL, [id]);
      yield* sql.run("DELETE FROM artifact_search WHERE draft_id = ?", [id]);
      for (const [index, doc] of docs.entries()) {
        yield* sql.run(
          `INSERT INTO artifact_docs (draft_id, path, rev, body, size_bytes, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [id, doc.path, state.doc_seq + index + 1, doc.body, utf8Size(doc.body), actor, now],
        );
        yield* reindexDoc(sql, id, doc.path, doc.body);
      }
      const totals = yield* sql.get<{ readonly n: number; readonly bytes: number }>(
        "SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM artifact_docs WHERE draft_id = ?",
        [id],
      );
      yield* saveState(
        sql,
        id,
        {
          seq: state.doc_seq + Math.max(docs.length, 1),
          count: totals?.n ?? 0,
          bytes: totals?.bytes ?? 0,
        },
        nowMs,
      );
      yield* logEvent(
        sql,
        id,
        { kind: "docs.restore", path: null, actor, payload: `{"docs":${docs.length}}` },
        nowMs,
      );
    }),
  );

interface CommitInput {
  readonly ref: string;
  readonly base?: number | undefined;
  readonly force?: boolean | undefined;
  readonly keep?: boolean | undefined;
  readonly caps?: ReadonlyArray<string> | undefined;
  readonly msg?: string | undefined;
  readonly from?: number | undefined;
  readonly restoreDocs?: boolean | undefined;
  readonly copy?: ReadonlyArray<string> | undefined;
  readonly rm?: ReadonlyArray<string> | undefined;
  readonly files?:
    | Readonly<Record<string, string | { readonly base64: string } | null>>
    | undefined;
}

/**
 * A typed artifact runs a built-in editor, so it may change `project/` only. The plain `page` type
 * (and an empty one) and a `type` artifact own their files. An unknown type is typed: fail closed.
 * An unlayered `doc` is as typed as a layered one, and a layered `page` (the default type) is
 * typed too: it runs the layer's editor.
 */
const isTypedArtifact = (artifact: Artifact): boolean =>
  artifact.type !== "type" &&
  (artifact.typeLayer !== null || (artifact.type !== "" && artifact.type !== "page"));

const typedWriteProblem = (artifact: Artifact, path: string) =>
  invalid(`This is a ${artifact.type} artifact: write only under project/ (got ${path}).`);

export const commitVersion = Effect.fn("artifact.commit")(function* commitVersion(
  input: CommitInput,
) {
  const host = yield* ArtifactHost;
  const access = yield* requireRole(input.ref, "edit");
  const { artifact } = access;
  const head = artifact.head;
  if (head > 0 && input.force !== true && input.base !== head) {
    return yield* new ArtifactConflict({
      message:
        input.base === undefined
          ? "base (the version you last saw) is required."
          : "The artifact moved.",
      head,
      ...(input.base === undefined ? {} : { base: input.base }),
    });
  }
  if (input.restoreDocs === true && input.from === undefined) {
    return yield* invalid("restoreDocs needs from.");
  }
  if (input.msg !== undefined && input.msg.length > MAX_MESSAGE_CHARS) {
    return yield* invalid(`A commit message has at most ${MAX_MESSAGE_CHARS} characters.`);
  }
  const headVersion = head > 0 ? yield* host.files.version(artifact.id, head) : undefined;
  if (head > 0 && headVersion === undefined) {
    return yield* new ArtifactFault({ message: "The head version is missing." });
  }
  const source =
    input.from === undefined ? undefined : yield* host.files.version(artifact.id, input.from);
  if (input.from !== undefined && source === undefined) {
    return yield* new ArtifactNotFound({ message: `Version ${input.from} not found.` });
  }

  const puts = new Map<string, FileMeta>();
  const blobs = new Map<string, NewBlob>();
  for (const entry of input.copy ?? []) {
    const copied = yield* readCopy(entry);
    puts.set(copied.dest, copied.meta);
  }
  const removes = new Set(input.rm ?? []);
  for (const [path, value] of Object.entries(input.files ?? {})) {
    if (!safePath(path)) {
      return yield* invalid(`Unsafe path ${path}.`);
    }
    if (value === null) {
      removes.add(path);
    } else {
      const bytes = yield* fileBytes(path, value);
      if (bytes.byteLength > MAX_FILE_BYTES) {
        return yield* new ArtifactLimit({
          message: `A file holds at most ${MAX_FILE_BYTES} bytes (got ${path}).`,
        });
      }
      const sha256 = sha256Of(bytes);
      blobs.set(sha256, { sha256, bytes });
      puts.set(path, { sha256, size: bytes.byteLength });
    }
  }
  for (const path of [...puts.keys(), ...removes]) {
    if (!safePath(path)) {
      return yield* invalid(`Unsafe path ${path}.`);
    }
    if (path.startsWith(SNAPSHOT_PREFIX)) {
      return yield* invalid(`${SNAPSHOT_PREFIX} is written by checkpoints only.`);
    }
  }

  const typed = isTypedArtifact(artifact);
  if (typed && puts.size > 0) {
    const live = yield* resolveFiles(artifact, head);
    for (const [path, meta] of puts) {
      if (live.files[path]?.sha256 === meta.sha256) {
        puts.delete(path);
      } else if (!path.startsWith("project/")) {
        return yield* typedWriteProblem(artifact, path);
      }
    }
  }
  if (typed) {
    // Removes, `keep: false` and a restore from another version change files too: outside
    // `project/`, the result must equal the head, whatever the layer.
    const wanted = new Map<string, FileMeta>(
      Object.entries(
        source !== undefined
          ? source.files
          : input.keep === false
            ? {}
            : (headVersion?.files ?? {}),
      ),
    );
    for (const [path, meta] of puts) {
      wanted.set(path, meta);
    }
    for (const path of removes) {
      wanted.delete(path);
    }
    const current = headVersion?.files ?? {};
    for (const path of new Set([...wanted.keys(), ...Object.keys(current)])) {
      // Checkpoint files are the host's own bookkeeping, not the caller's to change or keep.
      if (path.startsWith("project/") || path.startsWith(SNAPSHOT_PREFIX)) continue;
      if (wanted.get(path)?.sha256 !== current[path]?.sha256) {
        return yield* typedWriteProblem(artifact, path);
      }
    }
  }

  const start =
    source !== undefined ? source.files : input.keep === false ? {} : (headVersion?.files ?? {});
  const next = new Map<string, FileMeta>(Object.entries(start));
  for (const [path, meta] of puts) {
    next.set(path, meta);
  }
  for (const path of removes) {
    next.delete(path);
  }
  if (next.size > MAX_FILES) {
    return yield* new ArtifactLimit({ message: `An artifact holds at most ${MAX_FILES} files.` });
  }
  const files = Object.fromEntries(next);
  const caps = yield* normalizeCaps(input.caps ?? headVersion?.caps ?? []);

  const snapshot =
    input.restoreDocs === true && source !== undefined ? yield* loadSnapshot(source) : undefined;
  if (snapshot !== undefined) {
    const kept = yield* privateStats(host.sql, artifact.id);
    const bytes = snapshot.reduce((sum, doc) => sum + utf8Size(doc.body), kept?.bytes ?? 0);
    if (snapshot.length + (kept?.n ?? 0) > MAX_DOCS || bytes > MAX_DOC_TOTAL_BYTES) {
      return yield* new ArtifactLimit({
        message: "The checkpoint does not fit beside the comments.",
      });
    }
  }

  const version =
    headVersion !== undefined &&
    sameFiles(files, headVersion.files) &&
    caps.join("\n") === headVersion.caps.join("\n")
      ? headVersion
      : yield* host.files.commit({
          id: artifact.id,
          expectedHead: head,
          files,
          blobs: [...blobs.values()],
          msg: input.msg ?? "",
          by: host.caller.principal,
          base: head,
          caps,
        });
  if (snapshot !== undefined) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* restoreDocs(host.sql, artifact.id, snapshot, host.caller.principal, nowMs);
  }
  return { version: viewVersion(version, true) };
});

/** Prepare the same immutable snapshot for an explicit checkpoint or a prompt edit. */
export const checkpointFiles = Effect.fn("artifact.checkpointFiles")(function* (
  artifact: Artifact | undefined,
  replacement?: { readonly path: string; readonly body: string; readonly rev: number },
) {
  const host = yield* ArtifactHost;
  const head = artifact?.head ?? 0;
  const headVersion =
    artifact !== undefined && head > 0 ? yield* host.files.version(artifact.id, head) : undefined;
  if (head > 0 && headVersion === undefined) {
    return yield* new ArtifactFault({ message: "The head version is missing." });
  }
  const rows =
    artifact === undefined
      ? []
      : yield* host.sql.all<{
          readonly path: string;
          readonly rev: number;
          readonly body: string;
        }>(
          `SELECT path, rev, body FROM artifact_docs
     WHERE draft_id = ? AND ${SHARED_PATH_SQL}
     ORDER BY path`,
          [artifact.id],
        );

  const next =
    replacement === undefined
      ? rows
      : [...rows.filter((row) => row.path !== replacement.path), replacement];
  const chunks = chunkDocs(next);

  const files: Record<string, FileMeta> = Object.fromEntries(
    Object.entries(headVersion?.files ?? {}).filter(([path]) => !path.startsWith(SNAPSHOT_PREFIX)),
  );
  const blobs: Array<NewBlob> = [];
  for (const [index, chunk] of chunks.entries()) {
    const encoded = new TextEncoder().encode(chunk);
    const sha256 = sha256Of(encoded);
    blobs.push({ sha256, bytes: encoded });
    files[`${SNAPSHOT_PREFIX}docs-${index}.json`] = { sha256, size: encoded.byteLength };
  }
  return {
    files,
    blobs,
    caps: headVersion?.caps ?? [],
    expectedHead: head,
    base: head,
    count: next.length,
  };
});

export const checkpoint = Effect.fn("artifact.checkpoint")(function* checkpoint(input: {
  readonly ref: string;
  readonly msg?: string | undefined;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireRole(input.ref, "edit");
  const { artifact } = access;
  const snapshot = yield* checkpointFiles(artifact);
  const version = yield* host.files.commit({
    ...snapshot,
    id: artifact.id,
    msg: input.msg ?? "Checkpoint",
    by: host.caller.principal,
  });
  const nowMs = yield* Clock.currentTimeMillis;
  yield* host.sql.run(
    `INSERT INTO artifact_state (draft_id, checkpoint_at) VALUES (?, ?)
     ON CONFLICT (draft_id) DO UPDATE SET checkpoint_at = excluded.checkpoint_at`,
    [artifact.id, nowMs],
  );
  yield* logEvent(
    host.sql,
    artifact.id,
    {
      kind: "checkpoint",
      path: null,
      actor: host.caller.principal,
      payload: `{"docs":${snapshot.count},"version":${version.n}}`,
    },
    nowMs,
  );
  return {
    version: viewVersion(version, true),
    docs: snapshot.count,
    chunks: snapshot.blobs.length,
  };
});
