/** File paths, type-layer resolution and the view of one version. Reads only; no writes. */
import { Effect } from "effect";

import { invalid, utf8Size } from "./access.ts";
import type { InvalidInput } from "@pressbed/capability";
import type { ArtifactFault } from "./errors.ts";
import { ArtifactHost } from "./ports.ts";
import type { Artifact, FileMeta, VersionInfo } from "./ports.ts";

export const MAX_LAYER_DEPTH = 4;
export const MAX_FILES = 10_000;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
/** Document snapshots live here. A caller never writes this prefix by hand. */
export const SNAPSHOT_PREFIX = "_snapshot/";

const MAX_PATH_BYTES = 1024;

/** A relative path of clean segments: no `.`, `..`, empty segment, backslash or control byte. */
export const safePath = (path: string): boolean => {
  if (
    path === "" ||
    utf8Size(path) > MAX_PATH_BYTES ||
    path.startsWith("/") ||
    path.includes("\\")
  ) {
    return false;
  }
  if ([...path].some((char) => (char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f")) {
    return false;
  }
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
};

export interface Layer {
  readonly ref: string;
  /** `0` follows the type artifact's head. */
  readonly n: number;
}

/** `design`, `design@0` and `design@3`. */
export const parseLayer = (layer: string): Layer | undefined => {
  const at = layer.lastIndexOf("@");
  const pinned = at > 0 && /^\d+$/.test(layer.slice(at + 1));
  const ref = pinned ? layer.slice(0, at) : layer;
  return ref === "" ? undefined : { ref, n: pinned ? Number(layer.slice(at + 1)) : 0 };
};

export interface Resolved {
  /** Own files over the type's files. */
  readonly files: Readonly<Record<string, FileMeta>>;
  /** The type's caps, then the artifact's own, without repeats. */
  readonly caps: ReadonlyArray<string>;
}

type ResolveFailure = ArtifactFault | InvalidInput;

/** Fold an artifact's version over its type chain. A cycle or a chain past the depth fails. */
export const resolveFiles = (
  artifact: Artifact,
  version: number,
  depth = 0,
): Effect.Effect<Resolved, ResolveFailure, ArtifactHost> =>
  Effect.gen(function* resolve() {
    const host = yield* ArtifactHost;
    const own = version > 0 ? yield* host.files.version(artifact.id, version) : undefined;
    const ownFiles = own?.files ?? {};
    const ownCaps = own?.caps ?? [];
    const layer = artifact.typeLayer === null ? undefined : parseLayer(artifact.typeLayer);
    if (layer === undefined) {
      return { files: ownFiles, caps: ownCaps };
    }
    if (depth >= MAX_LAYER_DEPTH) {
      return yield* invalid(`Type layers nest at most ${MAX_LAYER_DEPTH} deep.`);
    }
    const base = yield* host.registry.find(layer.ref);
    if (base === undefined) {
      return { files: ownFiles, caps: ownCaps };
    }
    const pin = layer.n === 0 ? base.head : Math.min(layer.n, base.head);
    const below = yield* resolveFiles(base, pin, depth + 1);
    return {
      files: { ...below.files, ...ownFiles },
      caps: [...new Set([...below.caps, ...ownCaps])],
    };
  });

/** One version for a reader. Only an editor sees who wrote it and which files it holds. */
export const viewVersion = (version: VersionInfo, detail: boolean) => ({
  n: version.n,
  time: version.time,
  by: detail ? version.by : "",
  msg: version.msg,
  base: version.base,
  caps: [...version.caps],
  files: detail
    ? Object.fromEntries(
        Object.entries(version.files).map(([path, meta]) => [
          path,
          { hash: meta.sha256, size: meta.size },
        ]),
      )
    : {},
});
