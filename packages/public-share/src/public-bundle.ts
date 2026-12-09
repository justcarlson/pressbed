/**
 * Build and check a Mode 2 (true public) bundle: the pages, a Cobalt Framed `preview.png` and a
 * signed `manifest.sig.json` that hashes every other file in the bundle.
 *
 * The bundle holds no secret. It is meant to be read by anyone with the link, so a reader can
 * check the hashes and the Ed25519 signature against `/.well-known/pressbed-pubkey.json`.
 */
import { Effect, Schema } from "effect";
import { previewPngV2 } from "@pressbed/core/preview-png-v2";
import { injectShareCard } from "@pressbed/core/share-card";
import { validateHtmlDetailed } from "@pressbed/core/html-validator";
import { canonicalJson, sha256Hex, signBytes, utf8, verifyBytes } from "./crypto.ts";
import type { Signer } from "./crypto.ts";
import { cleanPathOf, preparePublicPages } from "./html-prep.ts";
import type { PreparedDoc, PublicPrepNote } from "./html-prep.ts";
import { buildPublicSandboxWrapper, injectStaticPublicMetaCsp } from "./sandbox-runner.ts";
import { CryptoError, Kid, PrepError, PublicSlug, ShareId } from "./schema.ts";
import type { PublicConfig, PublicKeyEntry } from "./schema.ts";

export const PUBLIC_MANIFEST_FILE = "manifest.sig.json";
export const PUBLIC_PREVIEW_FILE = "preview.png";
export const PUBLIC_MANIFEST_FORMAT = "pb-public-v1";

export type BundleFiles = Readonly<Record<string, string | Uint8Array>>;

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

/** What the signature covers. `files` holds every bundle file except the manifest itself. */
export const PublicManifestBody = Schema.Struct({
  fmt: Schema.Literal(PUBLIC_MANIFEST_FORMAT),
  slug: PublicSlug,
  shareId: ShareId,
  publishedAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  kid: Kid,
  files: Schema.Record(Schema.String, Sha256Hex),
});
export type PublicManifestBody = typeof PublicManifestBody.Type;

export const PublicManifestFile = Schema.Struct({
  ...PublicManifestBody.fields,
  signature: Schema.String,
});
export type PublicManifestFile = typeof PublicManifestFile.Type;
const decodeManifestFile = Schema.decodeUnknownEffect(Schema.fromJsonString(PublicManifestFile));

export interface PublicBundleInput {
  readonly doc: PreparedDoc;
  readonly slug: string;
  readonly shareId: string;
  /** The share host, such as `share.example.test`. No scheme. */
  readonly host: string;
  readonly publishedAt: string;
  readonly expiresAt: string | null;
  readonly signer: Signer;
  /** When `config.sandboxOrigin` is set, scripted pages stay intact and wrap in the sandbox shell. */
  readonly config?: PublicConfig | undefined;
}

export interface PublicBundle {
  /** Bundle-relative path to bytes. It holds `manifest.sig.json` and `preview.png`. */
  readonly files: BundleFiles;
  /** Site paths (`p/<slug>/...`) of every file, for the ledger and tombstones. */
  readonly sitePaths: ReadonlyArray<string>;
  /** The canonical URL of the share. */
  readonly url: string;
  readonly manifestSha256: string;
  readonly notes: ReadonlyArray<PublicPrepNote>;
}

const bytesOf = (value: string | Uint8Array): Uint8Array =>
  typeof value === "string" ? utf8(value) : value;

const hashesOf = (files: BundleFiles): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const path of Object.keys(files).sort()) {
    if (path === PUBLIC_MANIFEST_FILE) continue;
    out[path] = sha256Hex(bytesOf(files[path] ?? ""));
  }
  return out;
};

const pageTitle = (html: string, fallback: string): string =>
  validateHtmlDetailed(html).title ?? fallback;

export const buildPublicBundle = (
  input: PublicBundleInput,
): Effect.Effect<PublicBundle, PrepError | CryptoError> =>
  Effect.gen(function* () {
    const sandboxed = input.config?.sandboxOrigin !== undefined;
    const prepared = yield* preparePublicPages(input.doc, { preserveScripts: sandboxed });
    const base = `https://${input.host}/p/${input.slug}/`;
    const imageUrl = `${base}${PUBLIC_PREVIEW_FILE}`;
    const files: Record<string, string | Uint8Array> = {};
    for (const [path, html] of Object.entries(prepared.pages)) {
      const title = path === "index.html" ? input.doc.title : pageTitle(html, input.doc.title);
      const rendered =
        sandboxed && input.config !== undefined
          ? prepared.scriptedPages.has(path)
            ? buildPublicSandboxWrapper({
                title,
                html,
                navs: prepared.allowedNavs[path] ?? [],
                config: input.config,
              })
            : injectStaticPublicMetaCsp(html)
          : html;
      files[path] = injectShareCard(rendered, {
        title,
        url: `${base}${cleanPathOf(path)}`,
        imageUrl,
      });
    }
    files[PUBLIC_PREVIEW_FILE] = previewPngV2({
      title: input.doc.title,
      host: input.host,
      subtitle: "Public document",
    });

    const body: PublicManifestBody = {
      fmt: PUBLIC_MANIFEST_FORMAT,
      slug: input.slug,
      shareId: input.shareId,
      publishedAt: input.publishedAt,
      expiresAt: input.expiresAt,
      kid: input.signer.kid,
      files: hashesOf(files),
    };
    const signature = yield* signBytes(utf8(canonicalJson(body)), input.signer);
    const manifest = `${JSON.stringify({ ...body, signature }, null, 2)}\n`;
    files[PUBLIC_MANIFEST_FILE] = manifest;
    return {
      files,
      sitePaths: Object.keys(files)
        .sort()
        .map((path) => `p/${input.slug}/${path}`),
      url: base,
      manifestSha256: sha256Hex(manifest),
      notes: prepared.notes,
    };
  });

const bad = (message: string) => new CryptoError({ reason: "signature", message });

/**
 * Check a bundle the way a reader would: the manifest parses, its signature verifies against a
 * known key, and the files on hand match the hashes one for one. Extra or missing files fail.
 */
export const verifyPublicBundle = (
  files: BundleFiles,
  publicKeys: ReadonlyArray<PublicKeyEntry>,
): Effect.Effect<PublicManifestBody, CryptoError> =>
  Effect.gen(function* () {
    const raw = files[PUBLIC_MANIFEST_FILE];
    if (raw === undefined) return yield* bad("The bundle has no manifest.");
    const parsed = yield* decodeManifestFile(
      typeof raw === "string" ? raw : new TextDecoder().decode(raw),
    ).pipe(Effect.mapError(() => bad("The bundle manifest is not valid.")));
    const { signature, ...body } = parsed;
    const key = publicKeys.find((candidate) => candidate.kid === body.kid);
    if (key === undefined) return yield* bad("The bundle was signed with an unknown key.");
    const valid = yield* verifyBytes(utf8(canonicalJson(body)), signature, key.publicKey);
    if (!valid) return yield* bad("The bundle signature does not match.");
    const actual = hashesOf(files);
    const names = new Set([...Object.keys(actual), ...Object.keys(body.files)]);
    for (const name of names) {
      if (actual[name] !== body.files[name])
        return yield* bad(`The file ${name} does not match the manifest.`);
    }
    return body;
  });
