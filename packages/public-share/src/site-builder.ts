/**
 * Build the whole `site/` directory from durable state, the same way every time.
 *
 * Input: the config, the ledger, one signed envelope per Mode 1 share and one folder per Mode 2
 * share. Output: a map of site paths to bytes. Nothing here needs a document key or a passphrase.
 *
 * Why a full rebuild: every Pages deployment replaces the whole site, so a deploy that leaves out
 * a live share would take it down. The builder therefore writes every active share each time,
 * and re-wraps each Mode 1 envelope in the current shell, so one shell fix reaches every old link.
 *
 * Revoked shares: Cloudflare Pages keeps serving an asset that a newer deployment dropped, for
 * about a week. So a `revoking` or `tombstoned` share does not just vanish. Every path it ever
 * owned gets an inert replacement, which overwrites the old bytes at the edge.
 */
import { Effect } from "effect";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { previewPngV2 } from "@pressbed/core/preview-png-v2";
import { buildWellKnownPubkeyJson } from "./crypto.ts";
import {
  ENCRYPTED_PREVIEW_PATH,
  ENCRYPTED_PREVIEW_SHARE_PATH,
  OG_TITLE,
  buildShellHtml,
  shellHeaderCsp,
} from "./decryptor-shell.ts";
import type { ShellPolicyOptions } from "./decryptor-shell.ts";
import { publicHeaderCsp } from "./sandbox-runner.ts";
import { LedgerError, canonicalRedirectHost, redirectAliasHosts } from "./schema.ts";
import type { Ledger, LedgerEntry, PbEnvelopeV1, PublicConfig } from "./schema.ts";

export type SiteFiles = ReadonlyMap<string, string | Uint8Array>;

export interface SiteInputs {
  readonly config: PublicConfig;
  readonly ledger: Ledger;
  /** Signed envelopes by share id. */
  readonly envelopes: Readonly<Record<string, PbEnvelopeV1>>;
  /** Mode 2 bundles by slug: relative path to bytes. */
  readonly publicBundles: Readonly<Record<string, Readonly<Record<string, string | Uint8Array>>>>;
}

const ledgerFail = (message: string) => new LedgerError({ message });

// --- Fixed pages -------------------------------------------------------------------------------

const PAGE_STYLE =
  "html{background:#fafaf9;color:#1c1917}@media(prefers-color-scheme:dark){html{background:#0c0a09;color:#fafaf9}}" +
  "body{margin:0;font:16px/1.5 system-ui,-apple-system,sans-serif;display:grid;min-height:100dvh;place-items:center;padding:24px 16px calc(64px + env(safe-area-inset-bottom,0px))}" +
  "main{max-width:30rem}h1{font-size:1.4rem;line-height:1.25;margin:0 0 .5rem}p{margin:0;opacity:.75}";

const plainPage = (title: string, message: string): string =>
  [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="robots" content="noindex, nofollow, noarchive">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fafaf9">',
    '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0c0a09">',
    `<title>${title}</title>`,
    `<style>${PAGE_STYLE}</style>`,
    "</head>",
    `<body><main><h1>${title}</h1><p>${message}</p></main></body>`,
    "</html>",
    "",
  ].join("\n");

export const ROBOTS_TXT = "User-agent: *\nAllow: /\n";
export const NOT_FOUND_HTML = plainPage("Not found", "There is nothing at this address.");
export const REVOKED_HTML = plainPage("Removed", "The owner removed this document.");
export const INDEX_HTML = plainPage(
  "Pressbed Public Share",
  "Private documents are shared here by link. This page lists none.",
);
export const REVOKED_JSON = '{"revoked":true}\n';
// A 1x1 transparent PNG.
export const REVOKED_PNG: Uint8Array = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

/** The inert bytes for a revoked path, chosen by its extension. */
export const tombstoneFor = (path: string): string | Uint8Array => {
  const dot = path.lastIndexOf(".");
  const extension = dot === -1 ? "" : path.slice(dot).toLowerCase();
  if (extension === ".html" || extension === ".htm") return REVOKED_HTML;
  if (extension === ".png") return REVOKED_PNG;
  if (extension === ".json") return REVOKED_JSON;
  return "revoked\n";
};

// --- Headers -----------------------------------------------------------------------------------

const BASE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const ROBOTS_HEADER = "noindex, nofollow, noarchive";

export const shellPolicyOf = (config: PublicConfig): ShellPolicyOptions => ({
  sandboxOrigin: config.sandboxOrigin,
  canonicalHost: canonicalRedirectHost(config),
  aliasHosts: redirectAliasHosts(config),
});

/**
 * The `_headers` file. Cloudflare applies matching rules in order and merges them, so the broad
 * rule comes first and a later rule detaches (`!`) a header before it sets its own. The two
 * `pages.dev` rules come last, so a preview URL gets a sandbox policy whatever the paths set.
 */
export const buildHeaders = (config: PublicConfig): string => {
  const shellPolicy = shellPolicyOf(config);
  return [
    "/*",
    `  X-Robots-Tag: ${ROBOTS_HEADER}`,
    "  Referrer-Policy: no-referrer",
    "  X-Content-Type-Options: nosniff",
    `  Content-Security-Policy: ${BASE_CSP}`,
    "",
    "/s/*",
    "  ! Content-Security-Policy",
    `  Content-Security-Policy: ${shellHeaderCsp(config.publicKeys, shellPolicy)}`,
    "  Cache-Control: no-store",
    "",
    "/p/*",
    "  ! Content-Security-Policy",
    `  Content-Security-Policy: ${publicHeaderCsp(config)}`,
    "  Cache-Control: public, max-age=300, must-revalidate",
    "",
    "/.well-known/*",
    "  Cache-Control: public, max-age=300",
    "",
    ...["https://:project.pages.dev/*", "https://:version.:project.pages.dev/*"].flatMap(
      (pattern) => [
        pattern,
        "  ! Content-Security-Policy",
        "  ! Cache-Control",
        "  Content-Security-Policy: sandbox; default-src 'none'",
        "  Cache-Control: no-store",
        `  X-Robots-Tag: ${ROBOTS_HEADER}`,
        "",
      ],
    ),
  ].join("\n");
};

// --- Plan --------------------------------------------------------------------------------------

const isLive = (entry: LedgerEntry): boolean => entry.status === "active";
const isRevoked = (entry: LedgerEntry): boolean =>
  entry.status === "revoking" || entry.status === "tombstoned";

/** The path on the site for the page that a Mode 1 share is served from. */
export const e2eePagePath = (shareId: string): string => `s/${shareId}.html`;

export const planSite = (inputs: SiteInputs): Effect.Effect<SiteFiles, LedgerError> =>
  Effect.gen(function* () {
    const { config, ledger, envelopes, publicBundles } = inputs;
    const files = new Map<string, string | Uint8Array>();

    files.set("robots.txt", ROBOTS_TXT);
    files.set("404.html", NOT_FOUND_HTML);
    files.set("index.html", INDEX_HTML);
    files.set("_headers", buildHeaders(config));
    files.set(".well-known/pressbed-pubkey.json", buildWellKnownPubkeyJson(config.publicKeys));
    files.set(
      ENCRYPTED_PREVIEW_PATH,
      previewPngV2({ title: OG_TITLE, host: config.hosts.s, subtitle: "End-to-end encrypted" }),
    );
    const splitHosts = config.hosts.s !== config.hosts.share;
    if (splitHosts) {
      files.set(
        ENCRYPTED_PREVIEW_SHARE_PATH,
        previewPngV2({
          title: OG_TITLE,
          host: config.hosts.share,
          subtitle: "End-to-end encrypted",
        }),
      );
    }

    // Tombstones go in first. A live share that reuses a path then wins over a dead one.
    for (const entry of ledger.entries.filter(isRevoked)) {
      for (const path of entry.manifestPaths) files.set(path, tombstoneFor(path));
    }

    for (const entry of ledger.entries.filter(isLive)) {
      if (entry.mode === "e2ee") {
        const envelope = envelopes[entry.shareId];
        if (envelope === undefined)
          return yield* ledgerFail(`The envelope for ${entry.shareId} is missing.`);
        const hostKey = entry.hostKey ?? (splitHosts ? "s" : "share");
        files.set(
          e2eePagePath(entry.shareId),
          buildShellHtml({
            envelope,
            publicKeys: config.publicKeys,
            host: config.hosts[hostKey],
            previewPath:
              hostKey === "share" && splitHosts
                ? ENCRYPTED_PREVIEW_SHARE_PATH
                : ENCRYPTED_PREVIEW_PATH,
            ...shellPolicyOf(config),
          }),
        );
      } else {
        const slug = entry.slug;
        if (slug === undefined)
          return yield* ledgerFail(`The public share ${entry.shareId} has no slug.`);
        const bundle = publicBundles[slug];
        if (bundle === undefined)
          return yield* ledgerFail(`The files for the public share ${slug} are missing.`);
        for (const [relative, bytes] of Object.entries(bundle))
          files.set(`p/${slug}/${relative}`, bytes);
      }
    }
    return files;
  });

// --- Disk --------------------------------------------------------------------------------------

/**
 * Write a plan to `dir` in one step. The files go to a sibling folder first and swap in with a
 * rename, so a crash never leaves a half-written site.
 */
export const writeSite = (dir: string, files: SiteFiles): Effect.Effect<void, LedgerError> =>
  Effect.tryPromise({
    try: async () => {
      const staging = `${dir}.new-${process.pid}`;
      await rm(staging, { recursive: true, force: true });
      for (const [path, bytes] of files) {
        const target = join(staging, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
      }
      await rm(`${dir}.old`, { recursive: true, force: true });
      const exists = await access(dir).then(
        () => true,
        () => false,
      );
      if (exists) await rename(dir, `${dir}.old`);
      await rename(staging, dir);
      await rm(`${dir}.old`, { recursive: true, force: true });
    },
    catch: () => ledgerFail("The site folder could not be written."),
  });
