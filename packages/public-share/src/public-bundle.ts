/**
 * Build and check a Mode 2 (true public) bundle: the pages, a Horizon `preview.png` and a
 * signed `manifest.sig.json` that hashes every other file in the bundle.
 *
 * The bundle holds no secret. It is meant to be read by anyone with the link, so a reader can
 * check the hashes and the Ed25519 signature against `/.well-known/pressbed-pubkey.json`.
 */
import { Effect, Schema } from "effect";
import { injectDocumentChromeAndToc } from "@pressbed/core/html-rewriters";
import { previewPngV3 } from "@pressbed/core/preview-png-v3";
import { injectShareCard } from "@pressbed/core/share-card";
import { validateHtmlDetailed } from "@pressbed/core/html-validator";
import { canonicalJson, sha256Hex, signBytes, utf8, verifyBytes } from "./crypto.ts";
import type { Signer } from "./crypto.ts";
import { cleanUrlOf, preparePublicPages } from "./html-prep.ts";
import type { PreparedDoc } from "./html-prep.ts";
import { buildPublicSandboxWrapper, injectStaticPublicMetaCsp } from "./sandbox-runner.ts";
import { CryptoError, Kid, PublicSlug, ShareId } from "./schema.ts";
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

const bytesOf = (value: string | Uint8Array): Uint8Array =>
  typeof value === "string" ? utf8(value) : value;

/** The hash of every file but the manifest, in sorted path order. */
const hashesOf = (files: BundleFiles): Record<string, string> =>
  Object.fromEntries(
    Object.keys(files)
      .sort()
      .filter((path) => path !== PUBLIC_MANIFEST_FILE)
      .map((path) => [path, sha256Hex(bytesOf(files[path] ?? ""))]),
  );

export const buildPublicBundle = (input: PublicBundleInput) =>
  Effect.gen(function* () {
    const sandboxed = input.config?.sandboxOrigin !== undefined;
    const prepared = yield* preparePublicPages(input.doc, { preserveScripts: sandboxed });
    const base = `https://${input.host}/p/${input.slug}/`;
    const imageUrl = `${base}${PUBLIC_PREVIEW_FILE}?card=pressbed-v3`;
    // Bundle-relative path to bytes, `manifest.sig.json` and `preview.png` included.
    const files: Record<string, string | Uint8Array> = {};
    for (const [path, html] of Object.entries(prepared.pages)) {
      const title =
        path === "index.html"
          ? input.doc.title
          : (validateHtmlDetailed(html).title ?? input.doc.title);
      const isScripted = sandboxed && prepared.scriptedPages.has(path);
      const withToc = injectDocumentChromeAndToc(html, {
        toc: true,
        includeScript: isScripted,
      }).html;
      const rendered = sandboxed
        ? isScripted
          ? buildPublicSandboxWrapper({
              title,
              html: withToc,
              navs: prepared.allowedNavs[path] ?? [],
              config: input.config,
            })
          : injectStaticPublicMetaCsp(withToc)
        : withToc;
      files[path] = injectShareCard(rendered, {
        title,
        url: `${base}${cleanUrlOf(path)}`,
        imageUrl,
      });
    }
    files[PUBLIC_PREVIEW_FILE] = previewPngV3({ kind: "public", title: input.doc.title });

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
      // The site path of every file, for the ledger and tombstones.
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
    const { signature, ...body } = yield* decodeManifestFile(
      new TextDecoder().decode(bytesOf(raw)),
    ).pipe(Effect.mapError(() => bad("The bundle manifest is not valid.")));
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
