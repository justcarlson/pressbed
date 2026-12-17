/** Artifact records: create, list, get, update, delete. */
import { Effect } from "effect";

import { invalid, requireRole, requireView } from "./access.ts";
import { ArtifactNotFound } from "./errors.ts";
import { parseLayer, resolveFiles } from "./files.ts";
import { ArtifactHost } from "./ports.ts";
import type { Access } from "./ports.ts";

const MAX_TITLE_CHARS = 200;
const MAX_FOLDER_CHARS = 100;
const INSTRUCTIONS_FILE = "INSTRUCTIONS.md";

type RoleName = "viewer" | "commenter" | "interactor" | "editor" | "owner";

const roleOf = (access: Access): RoleName => {
  if (access.owner) {
    return "owner";
  }
  if (access.edit) {
    return "editor";
  }
  if (access.interact) {
    return "interactor";
  }
  return access.comment ? "commenter" : "viewer";
};

export const artifactView = ({ artifact, ...access }: Access) => ({
  id: artifact.id,
  slug: artifact.slug,
  title: artifact.title,
  type: artifact.type,
  typeLayer: artifact.typeLayer,
  caps: [...artifact.caps],
  folder: artifact.folder,
  head: artifact.head,
  owner: artifact.owner,
  visibility: artifact.visibility,
  createdAt: artifact.createdAt,
  updatedAt: artifact.updatedAt,
  role: roleOf({ artifact, ...access }),
});

const cleanTitle = (title: string | undefined): string => {
  const trimmed = (title ?? "").trim().slice(0, MAX_TITLE_CHARS);
  return trimmed === "" ? "Untitled" : trimmed;
};

const cleanFolder = (folder: string | null | undefined) => {
  if (folder === undefined || folder === null) {
    return Effect.succeed(null);
  }
  const trimmed = folder.trim();
  if (trimmed === "") {
    return Effect.succeed(null);
  }
  return trimmed.length > MAX_FOLDER_CHARS || /[\r\n]/.test(trimmed)
    ? Effect.fail(invalid(`A folder is one line of ${MAX_FOLDER_CHARS} characters at most.`))
    : Effect.succeed(trimmed);
};

export const artifactCreate = Effect.fn("artifact.create")(function* artifactCreate(input: {
  readonly title?: string | undefined;
  readonly type?: string | undefined;
  readonly layer?: string | undefined;
  readonly folder?: string | undefined;
  readonly visibility?: string | undefined;
}) {
  const host = yield* ArtifactHost;
  const folder = yield* cleanFolder(input.folder);
  const type = input.type ?? "page";

  let typeLayer: string | null = null;
  let instructions: string | null = null;
  if (input.layer !== undefined) {
    const layer = parseLayer(input.layer);
    const found = layer === undefined ? undefined : yield* host.access(layer.ref);
    if (layer === undefined || found === undefined || !found.view) {
      return yield* invalid(`Type ${input.layer} not found.`);
    }
    if (found.artifact.type !== "type") {
      return yield* invalid(`${input.layer} is not a type artifact.`);
    }
    typeLayer = `${found.artifact.id}@${layer.n}`;
    const pin = layer.n === 0 ? found.artifact.head : Math.min(layer.n, found.artifact.head);
    const resolved = yield* resolveFiles(found.artifact, pin);
    const meta = resolved.files[INSTRUCTIONS_FILE];
    const bytes = meta === undefined ? undefined : yield* host.files.readBlob(meta.sha256);
    instructions = bytes === undefined ? null : new TextDecoder().decode(bytes);
  }

  const created = yield* host.registry.create({
    owner: host.caller.principal,
    title: cleanTitle(input.title),
    type,
    typeLayer,
    folder,
    visibility: input.visibility ?? null,
  });
  const access = yield* host.access(created.id);
  if (access === undefined) {
    return yield* new ArtifactNotFound({ message: "Artifact not found." });
  }
  return { artifact: artifactView(access), instructions };
});

export const artifactList = Effect.fn("artifact.list")(function* artifactList(input: {
  readonly folder?: string | undefined;
  readonly q?: string | undefined;
}) {
  const host = yield* ArtifactHost;
  const visible = yield* host.visible;
  const wanted = input.folder?.trim();
  const needle = input.q?.trim().toLowerCase() ?? "";
  // Only record fields match here, never a document body: a private document cannot leak.
  const matches = ({ artifact }: Access): boolean =>
    needle === "" ||
    [artifact.title, artifact.folder, artifact.type, artifact.slug].some((field) =>
      field?.toLowerCase().includes(needle),
    );
  return {
    artifacts: visible
      .filter(
        (access) => wanted === undefined || wanted === "" || access.artifact.folder === wanted,
      )
      .filter(matches)
      .map(artifactView)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
  };
});

export const artifactGet = Effect.fn("artifact.get")(function* artifactGet(input: {
  readonly ref: string;
}) {
  const access = yield* requireView(input.ref);
  return { artifact: artifactView(access) };
});

export const artifactUpdate = Effect.fn("artifact.update")(function* artifactUpdate(input: {
  readonly ref: string;
  readonly title?: string | undefined;
  readonly folder?: string | null | undefined;
  readonly visibility?: string | undefined;
}) {
  const host = yield* ArtifactHost;
  const needsOwner = input.folder !== undefined || input.visibility !== undefined;
  const access = yield* requireRole(input.ref, needsOwner ? "owner" : "edit");
  const folder = input.folder === undefined ? undefined : yield* cleanFolder(input.folder);
  const updated = yield* host.registry.update(access.artifact.id, {
    title: input.title === undefined ? undefined : cleanTitle(input.title),
    folder,
    visibility: input.visibility,
  });
  return { artifact: artifactView({ ...access, artifact: updated }) };
});

export const artifactDelete = Effect.fn("artifact.delete")(function* artifactDelete(input: {
  readonly ref: string;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireRole(input.ref, "owner");
  const id = access.artifact.id;
  yield* host.registry.remove(id);
  // The draft's foreign keys remove its documents and state; the search index and the log have none.
  // The `delete` event stays: it tells a subscriber that the artifact is gone.
  yield* host.sql.run("DELETE FROM artifact_search WHERE draft_id = ?", [id]);
  // The `draft.delete` event `registry.remove` appended is the record of who held access: keep it.
  yield* host.sql.run(
    "DELETE FROM artifact_events WHERE draft_id = ? AND kind NOT IN ('draft.delete', 'delete')",
    [id],
  );
  return { deleted: true };
});
