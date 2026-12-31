/**
 * What the cartridge needs from its host. The cartridge imports nothing from a server: the host
 * hands in these ports as one `ArtifactHost` service, built for one caller per request.
 */
import { Context } from "effect";
import type { Effect, Stream } from "effect";

import type { PromptDocument } from "./prompt-schema.ts";
import type {
  ArtifactConflict,
  ArtifactFault,
  ArtifactForbidden,
  ArtifactLimit,
} from "./errors.ts";

export type Param = string | number | bigint | null | Uint8Array;

/** SQL over the host's database. `tx` runs one transaction; a failure rolls it back. */
export interface Sql {
  readonly all: <Row extends object>(
    sql: string,
    params?: ReadonlyArray<Param>,
  ) => Effect.Effect<ReadonlyArray<Row>, ArtifactFault>;
  readonly get: <Row extends object>(
    sql: string,
    params?: ReadonlyArray<Param>,
  ) => Effect.Effect<Row | undefined, ArtifactFault>;
  readonly run: (
    sql: string,
    params?: ReadonlyArray<Param>,
  ) => Effect.Effect<number, ArtifactFault>;
  readonly tx: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E | ArtifactFault>;
}

export interface Artifact {
  readonly id: string;
  readonly slug: string | null;
  readonly title: string;
  /** `page | design | slides | doc | sheet | whiteboard | prompt | type`. */
  readonly type: string;
  /** `<type ref>@<n>`; `@0` follows the type's head. */
  readonly typeLayer: string | null;
  readonly caps: ReadonlyArray<string>;
  readonly folder: string | null;
  /** The newest version number; `0` before the first commit. */
  readonly head: number;
  readonly owner: string;
  readonly visibility: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** What the caller may do on one artifact. `owner` excludes an admin; `edit` includes both. */
export interface Access {
  readonly artifact: Artifact;
  readonly view: boolean;
  readonly comment: boolean;
  readonly interact: boolean;
  readonly edit: boolean;
  readonly owner: boolean;
}

export interface Caller {
  /** The account key. It names the caller in `users/<principal>/` and in comment authors. */
  readonly principal: string;
  /** The agent thread that makes this call, when one does. */
  readonly thread?: string | undefined;
  /**
   * The key scope behind the call: `node` is a machine key, `turn` an agent's turn token, `ro` and
   * `rw` read-only and full keys. A browser session has none.
   */
  readonly scope?: "ro" | "rw" | "turn" | "node" | undefined;
}

export interface FileMeta {
  readonly sha256: string;
  readonly size: number;
}

/** One version of an artifact. `files` are the version's own files, before type layering. */
export interface VersionInfo {
  readonly n: number;
  readonly time: string;
  readonly by: string;
  readonly msg: string;
  readonly base: number;
  readonly caps: ReadonlyArray<string>;
  readonly files: Readonly<Record<string, FileMeta>>;
}

export interface NewBlob {
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

export interface CommitInput {
  readonly id: string;
  /** The head the writer planned from. The host fails with a conflict when it moved. */
  readonly expectedHead: number;
  readonly files: Readonly<Record<string, FileMeta>>;
  /** Blobs that may be new to the store. */
  readonly blobs: ReadonlyArray<NewBlob>;
  readonly msg: string;
  readonly by: string;
  readonly base: number;
  readonly caps: ReadonlyArray<string>;
}

export interface Files {
  readonly versions: (id: string) => Effect.Effect<ReadonlyArray<VersionInfo>, ArtifactFault>;
  readonly version: (
    id: string,
    n: number,
  ) => Effect.Effect<VersionInfo | undefined, ArtifactFault>;
  readonly readBlob: (sha256: string) => Effect.Effect<Uint8Array | undefined, ArtifactFault>;
  /** Write one immutable version. */
  readonly commit: (
    input: CommitInput,
  ) => Effect.Effect<VersionInfo, ArtifactFault | ArtifactConflict | ArtifactLimit>;
}

/** Prepared before taking the write lock. Both the head and document sequence must still match. */
export interface PromptChange {
  readonly value: typeof PromptDocument.Type;
  readonly tags?: readonly string[] | undefined;
  readonly sequence: number;
  readonly snapshot: Omit<CommitInput, "id" | "by" | "msg">;
}

export interface NewArtifact {
  readonly prompt?: PromptChange;
  readonly owner: string;
  readonly title: string;
  readonly type: string;
  readonly typeLayer: string | null;
  readonly folder: string | null;
  readonly visibility: string | null;
}

export interface ArtifactPatch {
  readonly prompt?: PromptChange;
  readonly title?: string | undefined;
  readonly folder?: string | null | undefined;
  readonly visibility?: string | undefined;
}

export interface Registry {
  readonly create: (
    input: NewArtifact,
  ) => Effect.Effect<Artifact, ArtifactFault | ArtifactLimit | ArtifactConflict>;
  readonly update: (
    id: string,
    patch: ArtifactPatch,
  ) => Effect.Effect<
    Artifact,
    ArtifactFault | ArtifactLimit | ArtifactConflict | ArtifactForbidden
  >;
  /** Remove the artifact row, its versions and its blobs' references. */
  readonly remove: (id: string) => Effect.Effect<void, ArtifactFault>;
  /** An artifact by id or slug, with no access check. For type layers. */
  readonly find: (ref: string) => Effect.Effect<Artifact | undefined, ArtifactFault>;
}

export interface HostService {
  readonly sql: Sql;
  readonly files: Files;
  readonly registry: Registry;
  readonly caller: Caller;
  /** The caller's access to an artifact by id or slug, or `undefined` when it is not visible. */
  readonly access: (ref: string) => Effect.Effect<Access | undefined, ArtifactFault>;
  /** The artifacts the caller may view. */
  readonly visible: Effect.Effect<ReadonlyArray<Access>, ArtifactFault>;
  /** Visible prompts in ascending draft ID order, strictly after the supplied cursor. */
  readonly visiblePrompts: (after: string, match?: string) => Stream.Stream<Access, ArtifactFault>;
  /** A server secret derived for one purpose, as hex. It never leaves the server. */
  readonly kdf: (purpose: string) => string;
}

export class ArtifactHost extends Context.Service<ArtifactHost, HostService>()(
  "@pressbed/artifact-docs/Host",
) {}
