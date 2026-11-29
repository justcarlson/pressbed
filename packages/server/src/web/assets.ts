/**
 * Hashed static assets for the web pages. Each file under `tailplan_web/static/` is served as
 * `/assets/<stem>.<sha8><ext>`; a file in a subfolder, such as `fonts/`, uses the same flat URL.
 * The fonts and the mark load once, at module load. `dashboard.js` is built by the dashboard
 * bundler and joins through `registerAsset`. The lookup uses an exact dictionary, so a request
 * path never reaches the filesystem.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Schema } from "effect";

/** A required static asset is missing, or two assets share one name. */
export class WebAssetError extends Schema.TaggedError<WebAssetError>()("WebAssetError", {
  message: Schema.String,
}) {}

export const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

export const REQUIRED: ReadonlyArray<string> = [
  "tailplan-mark.svg",
  "geist-sans.woff2",
  "geist-mono.woff2",
  "dashboard.js",
];

export interface WebAsset {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly etag: string;
}

/** The repo root: `packages/server/src/web` is four levels below it. */
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
export const STATIC_DIR = path.join(ROOT, "tailplan_web", "static");

const sourceToHashed = new Map<string, string>();
const relative = new Map<string, string>();
const hashed = new Map<string, WebAsset>();
const duplicates: Array<string> = [];

const sha256Hex = (body: Uint8Array): string => createHash("sha256").update(body).digest("hex");

const add = (name: string, body: Uint8Array, contentType: string, rel: string): void => {
  const { name: stem, ext } = path.parse(name);
  const sha8 = sha256Hex(body).slice(0, 8);
  const hashedName = `${stem}.${sha8}${ext}`;
  const previous = sourceToHashed.get(name);
  if (previous !== undefined && previous !== hashedName) hashed.delete(previous);
  sourceToHashed.set(name, hashedName);
  relative.set(rel, name);
  hashed.set(hashedName, { body, contentType, etag: `"${sha8}"` });
};

/** Every non-symlink file under `dir`, in sorted order, as a path relative to it. */
const walk = (dir: string, prefix: string): ReadonlyArray<string> =>
  [...readdirSync(dir)].sort().flatMap((entry) => {
    const full = path.join(dir, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) return [];
    const rel = prefix === "" ? entry : `${prefix}/${entry}`;
    return stat.isDirectory() ? walk(full, rel) : stat.isFile() ? [rel] : [];
  });

const load = (): void => {
  if (!existsSync(STATIC_DIR)) return;
  for (const rel of walk(STATIC_DIR, "")) {
    const name = path.posix.basename(rel);
    const ext = path.parse(name).ext;
    const contentType = CONTENT_TYPES[ext];
    // `dashboard.js` comes from the dashboard bundler through `registerAsset`.
    if (contentType === undefined || ext === ".js") continue;
    if (sourceToHashed.has(name)) {
      duplicates.push(name);
      continue;
    }
    add(name, readFileSync(path.join(STATIC_DIR, rel)), contentType, rel);
  }
};

load();

/**
 * Add or replace one asset. `registerAsset("dashboard.js", body, type)` serves it as
 * `/assets/dashboard.<sha8>.js` with the etag `"<sha8>"`.
 */
export const registerAsset = (name: string, body: Uint8Array, contentType: string): void => {
  add(name, body, contentType, name);
};

const rstripSlash = (text: string): string => text.replace(/\/+$/u, "");

/** The hashed URL of a static file name or path, or `undefined` when it is missing. */
export const findAssetUrl = (baseUrl: string, name: string): string | undefined => {
  const hashedName = sourceToHashed.get(relative.get(name) ?? name);
  return hashedName === undefined ? undefined : `${rstripSlash(baseUrl)}/assets/${hashedName}`;
};

/** The hashed URL of a static file name or path, such as `fonts/geist-sans.woff2`. */
export const assetUrl = (baseUrl: string, name: string): string => {
  const url = findAssetUrl(baseUrl, name);
  if (url === undefined) {
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- Python raises KeyError for an unknown asset
    throw new WebAssetError({ message: `Unknown web asset: ${name}` });
  }
  return url;
};

/** `{body, contentType, etag}` for a hashed path, or `undefined`. */
export const lookupAsset = (relPath: string): WebAsset | undefined => hashed.get(relPath);

/** Throw `WebAssetError` when a required asset is missing or a file name repeats. */
export const checkReady = (): void => {
  const missing = REQUIRED.filter((name) => !sourceToHashed.has(name));
  if (missing.length > 0) {
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- the readiness check fails by throwing
    throw new WebAssetError({ message: `Missing web assets: ${missing.join(", ")}` });
  }
  if (duplicates.length > 0) {
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- the readiness check fails by throwing
    throw new WebAssetError({
      message: `Duplicate web asset names: ${[...new Set(duplicates)].sort().join(", ")}`,
    });
  }
};

/** A stable digest of every asset name and byte. */
export const assetsDigest = (): string => {
  const digest = createHash("sha256");
  for (const name of [...sourceToHashed.keys()].sort()) {
    const body = hashed.get(sourceToHashed.get(name) ?? "")?.body ?? new Uint8Array();
    digest.update(Buffer.concat([Buffer.from(name, "utf8"), Buffer.from([0])]));
    digest.update(Buffer.concat([body, Buffer.from([0])]));
  }
  return digest.digest("hex");
};

/**
 * The 12-character build id: the server entry file, the web sources and the assets. `sources` are
 * the file paths whose bytes join the digest, in sorted name order.
 */
export const buildId = (serverFile: string, sources: ReadonlyArray<string> = []): string => {
  const digest = createHash("sha256").update(readFileSync(serverFile));
  // Python sorts by code point; `localeCompare` would order `_` and case differently.
  const sorted = [...sources].sort((a, b) => {
    const left = path.basename(a);
    const right = path.basename(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const source of sorted) {
    digest.update(
      Buffer.concat([
        Buffer.from([0]),
        Buffer.from(path.basename(source), "utf8"),
        Buffer.from([0]),
      ]),
    );
    digest.update(readFileSync(source));
  }
  digest.update(
    Buffer.concat([Buffer.from("\0assets\0", "utf8"), Buffer.from(assetsDigest(), "ascii")]),
  );
  return digest.digest("hex").slice(0, 12);
};
