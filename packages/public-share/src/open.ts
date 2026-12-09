/**
 * Open a share on this machine. The key and the passphrase never leave it: the command fetches
 * the encrypted page, checks the Ed25519 signature against the key ring in the config, and
 * decrypts locally.
 *
 * Accepted inputs: `https://<s-host>/s/<id>#k=<key>` (the key may come apart, from stdin) or the
 * path of an offline capsule `.html` file.
 */
import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { decryptEnvelope } from "./crypto.ts";
import {
  DOC_KEY_RE,
  CryptoError,
  PbEnvelopeV1,
  SHARE_ID_RE,
  UsageError,
  allShareHosts,
} from "./schema.ts";
import type { ArchivePayloadV1, PublicConfig } from "./schema.ts";
import { atomicWrite } from "./ledger.ts";

const usage = (message: string) => new UsageError({ message });
const isCryptoError = Schema.is(CryptoError);
const MAX_PAGE_BYTES = 32 * 1024 * 1024;
const ENVELOPE_RE = /<script type="application\/json" id="pb-envelope">([\s\S]*?)<\/script>/u;

/** The envelope block of a share page or a capsule file. */
export const extractEnvelope = (html: string): Effect.Effect<PbEnvelopeV1, CryptoError> =>
  Effect.gen(function* () {
    const match = ENVELOPE_RE.exec(html);
    if (match?.[1] === undefined) {
      return yield* new CryptoError({
        reason: "format",
        message: "The page holds no Pressbed envelope.",
      });
    }
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PbEnvelopeV1))(match[1]).pipe(
      Effect.mapError(
        () => new CryptoError({ reason: "format", message: "The envelope is not valid." }),
      ),
    );
  });

export interface ParsedTarget {
  readonly kind: "url" | "file";
  /** The URL without its fragment, or the file path. */
  readonly location: string;
  readonly key: string | undefined;
}

/** Split `url#k=<key>`. The key is checked for its shape only. */
export const parseTarget = (value: string): Effect.Effect<ParsedTarget, UsageError> =>
  Effect.gen(function* () {
    const raw = value.trim();
    if (!raw.includes("://"))
      return { kind: "file" as const, location: resolve(raw), key: undefined };
    const url = yield* Effect.try({
      try: () => new URL(raw),
      catch: () => usage("The share URL is not valid."),
    });
    if (url.protocol !== "https:") return yield* usage("The share URL must use HTTPS.");
    const fragment = new URLSearchParams(url.hash.replace(/^#/u, ""));
    const key = fragment.get("k") ?? undefined;
    if (key !== undefined && !DOC_KEY_RE.test(key))
      return yield* usage("The key in the link is not valid.");
    url.hash = "";
    return { kind: "url" as const, location: url.href, key };
  });

export interface OpenInput {
  readonly target: string;
  /** A key from `--key-stdin`. It beats a key in the link. */
  readonly key?: string | undefined;
  readonly passphrase?: string | undefined;
  readonly config: PublicConfig;
  readonly now: Date;
}

export interface Opened {
  readonly shareId: string;
  readonly expiresAt: string | null;
  readonly archive: ArchivePayloadV1;
}

const fetchPage = (
  location: string,
  config: PublicConfig,
): Effect.Effect<string, UsageError | CryptoError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const url = new URL(location);
    // Only a configured host. The key ring comes from the config, so another host would fail the
    // signature check anyway, but a clear error is better.
    if (!allShareHosts(config).includes(url.host.toLowerCase()))
      return yield* usage("The share URL is not on the configured share host.");
    const match = /^\/s\/([A-Za-z0-9_-]{22})\/?$/u.exec(url.pathname);
    if (match?.[1] === undefined || !SHARE_ID_RE.test(match[1]))
      return yield* usage("The share URL has no valid share id.");
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* client.execute(HttpClientRequest.get(url.href));
        if (response.status !== 200) {
          return yield* new CryptoError({
            reason: "format",
            message: `The host answered with status ${response.status}.`,
          });
        }
        return yield* response.text;
      }),
    ).pipe(
      Effect.mapError((error) =>
        isCryptoError(error)
          ? error
          : new CryptoError({ reason: "format", message: "The share page could not be fetched." }),
      ),
    );
  });

const readCapsule = (path: string): Effect.Effect<string, UsageError> =>
  Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: () => usage("The capsule file cannot be read."),
  }).pipe(
    Effect.filterOrFail(
      (text) => text.length <= MAX_PAGE_BYTES,
      () => usage("The capsule file cannot be read."),
    ),
  );

/** Fetch, verify and decrypt. It fails closed on any wrong key, passphrase, signature or expiry. */
export const openShare = (
  input: OpenInput,
): Effect.Effect<Opened, UsageError | CryptoError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const target = yield* parseTarget(input.target);
    const key = input.key ?? target.key;
    if (key === undefined)
      return yield* usage("No key. Put it in the link as #k=KEY, or use --key-stdin.");
    if (!DOC_KEY_RE.test(key)) return yield* usage("The key is not valid.");
    const html =
      target.kind === "url"
        ? yield* fetchPage(target.location, input.config)
        : yield* readCapsule(target.location);
    const envelope = yield* extractEnvelope(html);
    const archive = yield* decryptEnvelope({
      envelope,
      docKey: key,
      passphrase: input.passphrase,
      publicKeys: input.config.publicKeys,
      now: input.now,
    });
    return { shareId: envelope.shareId, expiresAt: envelope.expiresAt, archive };
  });

/** Write the pages of an archive under `dir`. A page path can never leave `dir`. */
export const writeArchive = (
  dir: string,
  archive: ArchivePayloadV1,
): Effect.Effect<ReadonlyArray<string>, UsageError> =>
  Effect.gen(function* () {
    const root = resolve(dir);
    const written: string[] = [];
    yield* Effect.tryPromise({
      try: () => mkdir(root, { recursive: true, mode: 0o700 }),
      catch: () => usage("The output folder cannot be made."),
    });
    for (const [path, html] of Object.entries(archive.pages)) {
      const target = resolve(join(root, path));
      if (!target.startsWith(root + sep))
        return yield* usage("An archive page path leaves the output folder.");
      yield* atomicWrite(target, html, 0o600).pipe(
        Effect.mapError(() => usage("A page could not be written.")),
      );
      written.push(path);
    }
    return written;
  });
