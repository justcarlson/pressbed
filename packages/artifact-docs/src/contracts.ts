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
  "prompt",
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
  Schema.Union([
    Schema.String,
    Schema.Struct({
      base64: Schema.String.annotate({ description: "Base64-encoded file bytes." }),
    }),
  ]),
);

export const invoke = (action: string) => ({ action, policyClass: "invoke" }) as const;

export const ref = Schema.String.annotate({ description: "Artifact id or slug" });
const ifMatch = Schema.optionalKey(
  Schema.Int.annotate({
    description: "Required document revision; 0 means the document must not exist",
  }),
);

export const artifactCreate = defineContract("artifact_create", {
  mcpName: "create_artifact",
  description:
    "Create an empty artifact. `layer` names a type artifact (`design`, `design@2`) whose files sit under this artifact's own.",
  annotations: { title: "Create artifact" },
  authorization: invoke("artifact.create"),
  failure: Failure,
  http: { method: "POST", path: "/a" },
  input: Schema.Struct({
    title: Schema.optionalKey(Schema.String).annotate({
      description: "Title to display for this artifact.",
    }),
    type: Schema.optionalKey(Schema.Literals(ARTIFACT_TYPES)).annotate({
      description: "Artifact type. Defaults to page.",
    }),
    layer: Schema.optionalKey(Schema.String).annotate({
      description: "Base type artifact ID or slug with an optional @version.",
    }),
    folder: Schema.optionalKey(Schema.String).annotate({
      description: "Folder name for this artifact.",
    }),
    visibility: Schema.optionalKey(
      Schema.Literals(["private", "workspace", "authenticated"]),
    ).annotate({ description: "Who can read this artifact without an explicit grant." }),
  }),
  output: Schema.Struct({ artifact: ArtifactView, instructions: Schema.NullOr(Schema.String) }),
});

export const artifactList = defineContract("artifact_list", {
  mcpName: "list_artifacts",
  description:
    "List the artifacts you can view, newest first. `q` keeps those whose title, folder, type or slug holds it.",
  annotations: { readOnly: true, idempotent: true, title: "List artifacts" },
  authorization: invoke("artifact.list"),
  failure: Failure,
  http: { method: "GET", path: "/a" },
  input: Schema.Struct({
    folder: Schema.optionalKey(Schema.String).annotate({
      description: "Folder name for this artifact.",
    }),
    q: Schema.optionalKey(Schema.String).annotate({
      description: "Text to find in the artifact metadata.",
    }),
  }),
  output: Schema.Struct({ artifacts: Schema.Array(ArtifactView) }),
});

export const artifactGet = defineContract("artifact_get", {
  mcpName: "get_artifact",
  description:
    "Read one artifact by ID or slug. Returns its current title, version, visibility and your role.",
  annotations: { readOnly: true, idempotent: true, title: "Get artifact" },
  authorization: invoke("artifact.read"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref" },
  input: Schema.Struct({ ref }),
  output: Schema.Struct({ artifact: ArtifactView }),
});

export const artifactUpdate = defineContract("artifact_update", {
  mcpName: "update_artifact",
  description:
    "Change the title of an artifact as an editor. Only its owner can change the folder or visibility.",
  annotations: { idempotent: true, title: "Update artifact" },
  authorization: invoke("artifact.update"),
  failure: Failure,
  http: { method: "PATCH", path: "/a/:ref" },
  input: Schema.Struct({
    ref,
    title: Schema.optionalKey(Schema.String).annotate({
      description: "Title to display for this artifact.",
    }),
    folder: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
      description: "New folder name, or null to clear it.",
    }),
    visibility: Schema.optionalKey(
      Schema.Literals(["private", "workspace", "authenticated"]),
    ).annotate({ description: "Who can read this artifact without an explicit grant." }),
  }),
  output: Schema.Struct({ artifact: ArtifactView }),
});

export const artifactDelete = defineContract("artifact_delete", {
  mcpName: "delete_artifact",
  description:
    "Delete an artifact and all its versions and documents permanently. Only its owner can do this.",
  annotations: { destructive: true, idempotent: true, title: "Delete artifact" },
  authorization: invoke("artifact.delete"),
  failure: Failure,
  http: { method: "DELETE", path: "/a/:ref" },
  input: Schema.Struct({ ref }),
  output: Schema.Struct({ deleted: Schema.Boolean }),
});

export const artifactVersions = defineContract("artifact_versions", {
  mcpName: "list_versions",
  description:
    "List the immutable versions of an artifact, oldest first. Returns the head number and file metadata.",
  annotations: { readOnly: true, idempotent: true, title: "List versions" },
  authorization: invoke("artifact.versions"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref/v" },
  input: Schema.Struct({ ref }),
  output: Schema.Struct({ head: Schema.Int, versions: Schema.Array(VersionView) }),
});

export const artifactCommit = defineContract("artifact_commit", {
  mcpName: "commit_version",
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
    base: Schema.optionalKey(Schema.Int).annotate({
      description: "Expected head version when committing changes.",
    }),
    force: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Permit a commit despite a newer head.",
    }),
    keep: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Keep existing files when applying changes.",
    }),
    caps: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: "Capabilities to declare for the new version.",
    }),
    msg: Schema.optionalKey(Schema.String).annotate({
      description: "Message to store with the version.",
    }),
    from: Schema.optionalKey(Schema.Int).annotate({
      description: "Earlier version number to restore.",
    }),
    restoreDocs: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Restore shared documents from the selected checkpoint.",
    }),
    copy: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: "Files to copy as dest=ID[@N]:path.",
    }),
    rm: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: "File paths to remove.",
    }),
    files: Schema.optionalKey(Schema.Record(Schema.String, FileBody)).annotate({
      description: "Map of paths to UTF-8 text, base64 objects, or null to delete.",
    }),
  }),
  output: Schema.Struct({ version: VersionView }),
});

export const artifactReadFile = defineContract("artifact_read_file", {
  mcpName: "read_file",
  description:
    "Read one file of an artifact at a version (default the head). A missing or too-new version reads the head.",
  annotations: { readOnly: true, idempotent: true, title: "Read file" },
  authorization: invoke("artifact.file"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref/f/:path" },
  input: Schema.Struct({
    ref,
    path: Schema.String.annotate({ description: "File path within the artifact." }),
    version: Schema.optionalKey(Schema.Int).annotate({
      description: "Version number to read. Defaults to the head.",
    }),
  }),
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
  mcpName: "get_document",
  description:
    "Read one JSON document by artifact ID and path. Use the returned revision for conditional edits.",
  annotations: { readOnly: true, idempotent: true, title: "Get document" },
  authorization: invoke("artifact.doc.read"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref/d/:path" },
  input: Schema.Struct({
    ref,
    path: Schema.String.annotate({ description: "Path within the artifact." }),
  }),
  output: Schema.Struct({ doc: DocView }),
});

export const artifactDocList = defineContract("artifact_doc_list", {
  mcpName: "list_documents",
  description:
    "List the documents you can read on an artifact. Use a path prefix to limit the results.",
  annotations: { readOnly: true, idempotent: true, title: "List documents" },
  authorization: invoke("artifact.doc.list"),
  failure: Failure,
  http: { method: "GET", path: "/a/:ref/d" },
  input: Schema.Struct({
    ref,
    prefix: Schema.optionalKey(Schema.String).annotate({
      description: "Only list document paths with this prefix.",
    }),
    limit: Schema.optionalKey(Schema.Int).annotate({
      description: "Maximum entries to return in this page.",
    }),
  }),
  output: Schema.Struct({
    seq: Schema.Int,
    count: Schema.Int,
    bytes: Schema.Int,
    docs: Schema.Array(DocMeta),
  }),
});

export const artifactDocPut = defineContract("artifact_doc_put", {
  mcpName: "upsert_document",
  description:
    "Create or replace a JSON document at a path. Send ifMatch to require a specific revision.",
  annotations: { idempotent: true, title: "Put document" },
  authorization: invoke("artifact.doc.write"),
  failure: Failure,
  http: { method: "PUT", path: "/a/:ref/d/:path" },
  input: Schema.Struct({
    ref,
    path: Schema.String.annotate({ description: "Path within the artifact." }),
    data: Schema.Unknown.annotateKey({
      description: "JSON value to store, or object fields to merge for a patch.",
    }),
    ifMatch,
  }),
  output: Schema.Struct({ doc: DocMeta }),
});

export const artifactDocPatch = defineContract("artifact_doc_patch", {
  mcpName: "patch_document",
  description:
    "Merge top-level keys into a JSON object document. A missing document is created from `data`.",
  annotations: { title: "Patch document" },
  authorization: invoke("artifact.doc.write"),
  failure: Failure,
  http: { method: "PATCH", path: "/a/:ref/d/:path" },
  input: Schema.Struct({
    ref,
    path: Schema.String.annotate({ description: "Path within the artifact." }),
    data: Schema.Unknown.annotateKey({
      description: "JSON value to store, or object fields to merge for a patch.",
    }),
    ifMatch,
  }),
  output: Schema.Struct({ doc: DocMeta }),
});

export const artifactDocDelete = defineContract("artifact_doc_delete", {
  mcpName: "delete_document",
  description:
    "Delete a document from an artifact by path. Send ifMatch to protect a newer revision.",
  annotations: { destructive: true, idempotent: true, title: "Delete document" },
  authorization: invoke("artifact.doc.write"),
  failure: Failure,
  http: { method: "DELETE", path: "/a/:ref/d/:path" },
  input: Schema.Struct({
    ref,
    path: Schema.String.annotate({ description: "Path within the artifact." }),
    ifMatch,
  }),
  output: Schema.Struct({ deleted: Schema.Boolean }),
});

export const artifactCheckpoint = defineContract("artifact_checkpoint", {
  mcpName: "create_checkpoint",
  description:
    "Snapshot the shared documents (not comments, chats or per-user documents) into a new immutable version.",
  annotations: { title: "Checkpoint documents" },
  authorization: invoke("artifact.checkpoint"),
  failure: Failure,
  http: { method: "POST", path: "/a/:ref/checkpoint" },
  input: Schema.Struct({
    ref,
    msg: Schema.optionalKey(Schema.String).annotate({
      description: "Message to store with the version.",
    }),
  }),
  output: Schema.Struct({ version: VersionView, docs: Schema.Int, chunks: Schema.Int }),
});

/** The failure union every artifact-family contract declares. */
export { Failure as ArtifactFailure };
