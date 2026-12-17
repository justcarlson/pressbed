/**
 * The static files that the site listener serves under `/_/`: the runtime, the kit, the font, the
 * helper libraries and one hashed bundle per typed editor. The registry holds bytes only. It reads
 * no file and runs no bundler, so a Worker can use it. The Node loader is `bundle.ts`.
 */
import { createHash } from "node:crypto";

export interface ArtifactAsset {
  readonly bytes: Uint8Array;
  readonly type: string;
  readonly etag: string;
  /** A name that carries a hash of its bytes never changes. */
  readonly immutable: boolean;
}

/** The artifact types that run a typed editor bundle. Every other type is a plain page. */
export const TYPED_ARTIFACTS = ["doc", "design", "slides", "sheet", "whiteboard"] as const;

export type ArtifactClass = "typed" | "project" | "page";

/** `project/*` is inert, a typed type runs its editor, anything else is a plain interactive page. */
export const classifyArtifact = (artifactType: string): ArtifactClass =>
  artifactType === "project" || artifactType.startsWith("project/")
    ? "project"
    : (TYPED_ARTIFACTS as ReadonlyArray<string>).includes(artifactType)
      ? "typed"
      : "page";

const TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
};

const HASHED_RE = /^types\/[a-z]+\.[0-9a-f]{8}\.js$/u;

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot);
};

const assets = new Map<string, ArtifactAsset>();

/** The file names that `/_/` may serve: fixed names, `lib/*` and `types/<type>.<hash>.js`. */
export const isServedAssetPath = (name: string): boolean =>
  name === "rt.js" ||
  name === "shot.js" ||
  name === "kit.css" ||
  name === "hanken.woff2" ||
  HASHED_RE.test(name) ||
  (/^lib\/[A-Za-z0-9._-]+$/u.test(name) && !name.includes(".."));

/** Replace the registry. A name that `/_/` would never serve is kept out. */
export const registerArtifactAssets = (files: ReadonlyMap<string, Uint8Array>): void => {
  assets.clear();
  for (const [name, bytes] of files) {
    const type = TYPES[extensionOf(name)];
    if (type === undefined) {
      continue;
    }
    const sha = createHash("sha256").update(bytes).digest("hex");
    assets.set(name, {
      bytes,
      type,
      etag: `"${sha.slice(0, 16)}"`,
      immutable: HASHED_RE.test(name),
    });
  }
};

export const artifactAssetsLoaded = (): boolean => assets.size > 0;

/** One served asset by its path under `/_/`, or `undefined`. */
export const artifactAsset = (name: string): ArtifactAsset | undefined =>
  isServedAssetPath(name) ? assets.get(name) : undefined;

/** The Artifact Shell script (`artifact.js`). The shell page inlines it. It is never a `/_/` file. */
export const shellScript = (): Uint8Array | undefined => assets.get("artifact.js")?.bytes;

/** The gallery script (`gallery.js`). `/artifacts` inlines it. It is never a `/_/` file. */
export const galleryScript = (): Uint8Array | undefined => assets.get("gallery.js")?.bytes;

/** The hashed path of a typed editor bundle, such as `types/doc.0123abcd.js`. */
export const typedBundlePath = (type: string): string | undefined => {
  for (const name of assets.keys()) {
    if (HASHED_RE.test(name) && name.startsWith(`types/${type}.`)) {
      return name;
    }
  }
  return undefined;
};
