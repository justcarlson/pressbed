/**
 * The artifact capability contracts. A server implements them, a CLI projects the same contracts
 * over HTTP, and MCP and OpenAPI read them. Nothing here touches a host.
 */
import { Schema } from "effect";
import { defineContract, InvalidInput } from "@pressbed/capability";

import {
  ArtifactConflict,
  ArtifactFault,
  ArtifactForbidden,
  ArtifactLimit,
  ArtifactNotFound,
} from "./errors.ts";

export const ARTIFACT_TYPES = [
  "page",
  "design",
  "slides",
  "doc",
  "sheet",
  "whiteboard",
  "type",
] as const;

export const Failure = Schema.Union([
  InvalidInput,
  ArtifactNotFound,
  ArtifactForbidden,
  ArtifactConflict,
  ArtifactLimit,
  ArtifactFault,
]);

const ArtifactView = Schema.Struct({
  id: Schema.String,
  slug: Schema.NullOr(Schema.String),
  title: Schema.String,
  type: Schema.String,
  typeLayer: Schema.NullOr(Schema.String),
  caps: Schema.Array(Schema.String),
  folder: Schema.NullOr(Schema.String),
  head: Schema.Int,
  owner: Schema.String,
  visibility: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  role: Schema.Literals(["viewer", "commenter", "interactor", "editor", "owner"]),
});

const VersionView = Schema.Struct({
  n: Schema.Int,
  time: Schema.String,
  by: Schema.String,
  msg: Schema.String,
  base: Schema.Int,
  caps: Schema.Array(Schema.String),
  files: Schema.Record(Schema.String, Schema.Struct({ hash: Schema.String, size: Schema.Int })),
});

const DocMeta = Schema.Struct({
  path: Schema.String,
  rev: Schema.Int,
  size: Schema.Int,
  by: Schema.NullOr(Schema.String),
  time: Schema.String,
});

const DocView = Schema.Struct({
  path: Schema.String,
  rev: Schema.Int,
  size: Schema.Int,
  by: Schema.NullOr(Schema.String),
  time: Schema.String,
  data: Schema.Unknown,
});

const FileBody = Schema.NullOr(
  Schema.Union([Schema.String, Schema.Struct({ base64: Schema.String })]),
);

export const invoke = (action: string) => ({ action, policyClass: "invoke" }) as const;

export const ref = Schema.String.annotate({ description: "Artifact id or slug" });
const ifMatch = Schema.optionalKey(
  Schema.Int.annotate({
    description: "Required document revision; 0 means the document must not exist",
  }),
);

export const artifactCreate = defineContract("artifact_create", {
  description:
    "Create an empty artifact. `layer` names a type artifact (`design`, `design@2`) whose files sit under this artifact's own.",
  annotations: { title: "Create artifact" },
  authorization: invoke("artifact.create"),
  failure: Failure,
  http: { method: "POST", path: "/a" },
  input: Schema.Struct({
    title: Schema.optionalKey(Schema.String),
    type: Schema.optionalKey(Schema.Literals(ARTIFACT_TYPES)),
    layer: Schema.optionalKey(Schema.String),
    folder: Schema.optionalKey(Schema.String),
    visibility: Schema.optionalKey(Schema.Literals(["private", "workspace", "authenticated"])),
  }),
  output: Schema.Struct({ artifact: ArtifactView, instructions: Schema.NullOr(Schema.String) }),
});

export const artifactList = defineContract("artifact_list", {
  description:
    "List the artifacts you can view, newest first. `q` keeps those whose title, folder, type or slug holds it.",
  annotations: { readOnly: true, idempotent: true, title: "List artifacts" },
  authorization: invoke("artifact.list"),
  failure: Failure,
  http: { method: "GET", path: "/a" },
  input: Schema.Struct({
    folder: Schema.optionalKey(Schema.String),
    q: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({ artifacts: Schema.Array(ArtifactView) }),
});

export const artifactGet = defineContract("artifact_get", {
  description: "Read one artifact's record and your role on it.",
  annotations: { readOnly: true, idempotent: true, title: "Get artifact" },
  authorization: invoke("artifact.read"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref" },
  input: Schema.Struct({ ref }),
  output: Schema.Struct({ artifact: ArtifactView }),
});

export const artifactUpdate = defineContract("artifact_update", {
  description: "Change an artifact's title (editor), or its folder or visibility (owner).",
  annotations: { idempotent: true, title: "Update artifact" },
  authorization: invoke("artifact.update"),
  failure: Failure,
  http: { method: "PATCH", path: "/a/:ref" },
  input: Schema.Struct({
    ref,
    title: Schema.optionalKey(Schema.String),
    folder: Schema.optionalKey(Schema.NullOr(Schema.String)),
    visibility: Schema.optionalKey(Schema.Literals(["private", "workspace", "authenticated"])),
  }),
  output: Schema.Struct({ artifact: ArtifactView }),
});

export const artifactDelete = defineContract("artifact_delete", {
  description: "Delete an artifact with its versions and documents. Owner only.",
  annotations: { destructive: true, idempotent: true, title: "Delete artifact" },
  authorization: invoke("artifact.delete"),
  failure: Failure,
  http: { method: "DELETE", path: "/a/:ref" },
  input: Schema.Struct({ ref }),
  output: Schema.Struct({ deleted: Schema.Boolean }),
});

export const artifactVersions = defineContract("artifact_versions", {
  description: "List an artifact's versions, newest last.",
  annotations: { readOnly: true, idempotent: true, title: "List versions" },
  authorization: invoke("artifact.versions"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref/v" },
  input: Schema.Struct({ ref }),
  output: Schema.Struct({ head: Schema.Int, versions: Schema.Array(VersionView) }),
});

export const artifactCommit = defineContract("artifact_commit", {
  description:
    "Commit files as a new version. `base` is the head you planned from: a newer head fails with a conflict. " +
    "`files` maps a path to text, `{base64}` or null (delete). `from` restores version N; `restoreDocs` also restores its checkpointed documents. " +
    "`copy` entries read `dest=ID[@N]:path`.",
  annotations: { title: "Commit version" },
  authorization: invoke("artifact.commit"),
  failure: Failure,
  http: { method: "POST", path: "/a/:ref/v" },
  input: Schema.Struct({
    ref,
    base: Schema.optionalKey(Schema.Int),
    force: Schema.optionalKey(Schema.Boolean),
    keep: Schema.optionalKey(Schema.Boolean),
    caps: Schema.optionalKey(Schema.Array(Schema.String)),
    msg: Schema.optionalKey(Schema.String),
    from: Schema.optionalKey(Schema.Int),
    restoreDocs: Schema.optionalKey(Schema.Boolean),
    copy: Schema.optionalKey(Schema.Array(Schema.String)),
    rm: Schema.optionalKey(Schema.Array(Schema.String)),
    files: Schema.optionalKey(Schema.Record(Schema.String, FileBody)),
  }),
  output: Schema.Struct({ version: VersionView }),
});

export const artifactReadFile = defineContract("artifact_read_file", {
  description:
    "Read one file of an artifact at a version (default the head). A missing or too-new version reads the head.",
  annotations: { readOnly: true, idempotent: true, title: "Read file" },
  authorization: invoke("artifact.file"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref/f/:path" },
  input: Schema.Struct({ ref, path: Schema.String, version: Schema.optionalKey(Schema.Int) }),
  output: Schema.Struct({
    path: Schema.String,
    version: Schema.Int,
    size: Schema.Int,
    sha256: Schema.String,
    encoding: Schema.Literals(["utf8", "base64"]),
    content: Schema.String,
  }),
});

export const artifactDocGet = defineContract("artifact_doc_get", {
  description: "Read one document of an artifact.",
  annotations: { readOnly: true, idempotent: true, title: "Get document" },
  authorization: invoke("artifact.doc.read"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref/d/:path" },
  input: Schema.Struct({ ref, path: Schema.String }),
  output: Schema.Struct({ doc: DocView }),
});

export const artifactDocList = defineContract("artifact_doc_list", {
  description: "List the documents you may read, optionally under a path prefix.",
  annotations: { readOnly: true, idempotent: true, title: "List documents" },
  authorization: invoke("artifact.doc.list"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref/d" },
  input: Schema.Struct({
    ref,
    prefix: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int),
  }),
  output: Schema.Struct({
    seq: Schema.Int,
    count: Schema.Int,
    bytes: Schema.Int,
    docs: Schema.Array(DocMeta),
  }),
});

export const artifactDocPut = defineContract("artifact_doc_put", {
  description: "Create or replace one JSON document. `ifMatch` is the revision you read.",
  annotations: { idempotent: true, title: "Put document" },
  authorization: invoke("artifact.doc.write"),
  failure: Failure,
  http: { method: "PUT", path: "/a/:ref/d/:path" },
  input: Schema.Struct({ ref, path: Schema.String, data: Schema.Unknown, ifMatch }),
  output: Schema.Struct({ doc: DocMeta }),
});

export const artifactDocPatch = defineContract("artifact_doc_patch", {
  description:
    "Merge top-level keys into a JSON object document. A missing document is created from `data`.",
  annotations: { title: "Patch document" },
  authorization: invoke("artifact.doc.write"),
  failure: Failure,
  http: { method: "PATCH", path: "/a/:ref/d/:path" },
  input: Schema.Struct({ ref, path: Schema.String, data: Schema.Unknown, ifMatch }),
  output: Schema.Struct({ doc: DocMeta }),
});

export const artifactDocDelete = defineContract("artifact_doc_delete", {
  description: "Delete one document.",
  annotations: { destructive: true, idempotent: true, title: "Delete document" },
  authorization: invoke("artifact.doc.write"),
  failure: Failure,
  http: { method: "DELETE", path: "/a/:ref/d/:path" },
  input: Schema.Struct({ ref, path: Schema.String, ifMatch }),
  output: Schema.Struct({ deleted: Schema.Boolean }),
});

export const artifactCheckpoint = defineContract("artifact_checkpoint", {
  description:
    "Snapshot the shared documents (not comments, chats or per-user documents) into a new immutable version.",
  annotations: { title: "Checkpoint documents" },
  authorization: invoke("artifact.checkpoint"),
  failure: Failure,
  http: { method: "POST", path: "/a/:ref/checkpoint" },
  input: Schema.Struct({ ref, msg: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ version: VersionView, docs: Schema.Int, chunks: Schema.Int }),
});

/** The failure union every artifact-family contract declares. */
export { Failure as ArtifactFailure };
