/**
 * The artifact browser files. esbuild bundles each script into one minified IIFE. The bytes are the
 * same on every run, so the hashed names stay stable.
 *
 * A container cannot build at start-up: its filesystem is read-only and it has no need of esbuild.
 * `build.ts` writes the files at image build time. `PRESSBED_ARTIFACT_ASSETS_DIR` names that folder
 * and `PRESSBED_ARTIFACT_BUNDLE` names the shell script. With either set, a missing file is an
 * error and esbuild never runs.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KIT_CSS } from "@pressbed/editors/kit-css";
import { buildSync } from "esbuild";
import { TYPED_ARTIFACTS, registerArtifactAssets } from "./registry.ts";

export const ARTIFACT_BUNDLE_ENV = "PRESSBED_ARTIFACT_BUNDLE";
export const ARTIFACT_ASSETS_DIR_ENV = "PRESSBED_ARTIFACT_ASSETS_DIR";

const SOURCE_DIR = import.meta.dirname;

/** The browser entry of the built-in `doc` editor. */
const DOC_ENTRY = fileURLToPath(import.meta.resolve("@pressbed/editors/doc-entry"));
/** The browser entry of the built-in `sheet` editor. */
const SHEET_ENTRY = fileURLToPath(import.meta.resolve("@pressbed/editors/sheet-entry"));

/** The browser entry of the built-in `design` editor. */
const DESIGN_ENTRY = fileURLToPath(import.meta.resolve("@pressbed/editors/design-entry"));

/** The browser entry of the built-in `slides` editor. */
const SLIDES_ENTRY = fileURLToPath(import.meta.resolve("@pressbed/editors/slides-entry"));

/** The browser entry of the built-in `whiteboard` editor. */
const WHITEBOARD_ENTRY = fileURLToPath(import.meta.resolve("@pressbed/editors/whiteboard-entry"));

/** All built-in typed editors ship a real bundle. */
const TYPE_ENTRIES: Readonly<Record<(typeof TYPED_ARTIFACTS)[number], string>> = {
  doc: DOC_ENTRY,
  sheet: SHEET_ENTRY,
  design: DESIGN_ENTRY,
  slides: SLIDES_ENTRY,
  whiteboard: WHITEBOARD_ENTRY,
};

const bundleAll = (entries: Readonly<Record<string, string>>): ReadonlyMap<string, Uint8Array> => {
  const entryPoints: Record<string, string> = {};
  for (const [name, entry] of Object.entries(entries)) {
    entryPoints[name] = isAbsolute(entry) ? entry : join(SOURCE_DIR, entry);
  }
  const result = buildSync({
    entryPoints,
    outdir: "out",
    bundle: true,
    format: "iife",
    target: "es2022",
    platform: "browser",
    conditions: ["production"],
    minify: true,
    legalComments: "none",
    sourcemap: false,
    write: false,
    charset: "utf8",
    logLevel: "silent",
  });
  const built = new Map<string, Uint8Array>();
  for (const file of result.outputFiles) {
    const base = file.path.replaceAll("\\", "/").split("/").pop() ?? "";
    if (base.endsWith(".js")) {
      built.set(base.slice(0, -3), file.contents);
    }
  }
  return built;
};

const hash8 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 8);

/**
 * Every browser file, by its path under `/_/`, plus `artifact.js` and `gallery.js` (never served
 * under `/_/`). One esbuild pass bundles every entry in parallel with byte-stable output.
 */
export const buildArtifactFiles = (): Map<string, Uint8Array> => {
  const files = new Map<string, Uint8Array>();
  const encoder = new TextEncoder();
  const entries: Record<string, string> = {
    rt: "rt.ts",
    shot: "shot.ts",
    artifact: "shell-bridge.ts",
    gallery: "gallery/entry.ts",
  };
  for (const type of TYPED_ARTIFACTS) {
    entries[`type-${type}`] = TYPE_ENTRIES[type];
  }
  const built = bundleAll(entries);
  const take = (name: string): Uint8Array => built.get(name) ?? new Uint8Array();
  files.set("rt.js", take("rt"));
  files.set("shot.js", take("shot"));
  files.set("artifact.js", take("artifact"));
  files.set("gallery.js", take("gallery"));
  files.set("kit.css", encoder.encode(KIT_CSS));
  files.set(
    "hanken.woff2",
    new Uint8Array(readFileSync(join(SOURCE_DIR, "assets", "hanken.woff2"))),
  );
  for (const type of TYPED_ARTIFACTS) {
    const bytes = take(`type-${type}`);
    files.set(`types/${type}.${hash8(bytes)}.js`, bytes);
  }
  return files;
};

const readFolder = (dir: string): Map<string, Uint8Array> => {
  const files = new Map<string, Uint8Array>();
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const full = join(dir, name);
    if (statSync(full).isFile()) {
      files.set(name.split("\\").join("/"), new Uint8Array(readFileSync(full)));
    }
  }
  return files;
};

/** The last load, keyed by the two variables that made it ("" for a fresh build). */
let loadedKey: string | undefined;

/** Register the artifact files: the prebuilt folder when named, else a fresh build. */
export const loadArtifactAssets = (environ: NodeJS.ProcessEnv = process.env): void => {
  const dir = environ[ARTIFACT_ASSETS_DIR_ENV] ?? "";
  const shell = environ[ARTIFACT_BUNDLE_ENV] ?? "";
  const key = `${dir}\n${shell}`;
  if (loadedKey === key) {
    return;
  }
  const files = dir === "" ? buildArtifactFiles() : readFolder(dir);
  if (shell !== "") {
    files.set("artifact.js", new Uint8Array(readFileSync(shell)));
  }
  registerArtifactAssets(files);
  loadedKey = key;
};
