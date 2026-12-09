/**
 * Schemas and tagged errors for `@pressbed/public-share`: identifiers, the `pb-e2ee-v1` envelope,
 * the encrypted archive, the operator config and the local ledger.
 *
 * Nothing here stores a document key or a passphrase. A ledger entry holds only what the
 * operator needs to expire, revoke and re-wrap a share.
 */
import { Schema } from "effect";

// --- Errors ------------------------------------------------------------------------------------

/** A crypto step failed closed: bad key, bad passphrase, tampered bytes or a bad signature. */
export class CryptoError extends Schema.TaggedError<CryptoError>()("CryptoError", {
  reason: Schema.Literals([
    "key",
    "passphrase",
    "ciphertext",
    "aad",
    "signature",
    "padding",
    "format",
    "expired",
  ]),
  message: Schema.String,
}) {}

/** The scanner blocked a publish. `findings` never holds a matched value. */
export class ScanBlockedError extends Schema.TaggedError<ScanBlockedError>()("ScanBlockedError", {
  message: Schema.String,
  findings: Schema.Array(
    Schema.Struct({
      rule: Schema.String,
      kind: Schema.Literals(["credential", "topology"]),
      hash8: Schema.String,
      line: Schema.Int,
      page: Schema.String,
    }),
  ),
}) {}

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  message: Schema.String,
}) {}

export class LedgerError extends Schema.TaggedError<LedgerError>()("LedgerError", {
  message: Schema.String,
}) {}

export class PrepError extends Schema.TaggedError<PrepError>()("PrepError", {
  message: Schema.String,
}) {}

export class PagesError extends Schema.TaggedError<PagesError>()("PagesError", {
  message: Schema.String,
  code: Schema.optionalKey(Schema.Int),
  status: Schema.optionalKey(Schema.Int),
  /** True once `POST /deployments` was sent: Cloudflare may have made the deployment live. */
  deploymentAttempted: Schema.optionalKey(Schema.Boolean),
  /** The id of the deployment the server created, when it is known. */
  deploymentId: Schema.optionalKey(Schema.String),
}) {}

export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  message: Schema.String,
}) {}

// --- Identifiers -------------------------------------------------------------------------------

export const SHARE_ID_RE = /^[A-Za-z0-9_-]{22}$/u;
export const DOC_KEY_RE = /^[A-Za-z0-9_-]{43}$/u;
export const PUBLIC_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/u;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const KID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/u;
export const SANDBOX_ORIGIN_RE =
  /^(?:https:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::[0-9]{1,5})?|http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?)$/u;
export const FINDING_RE = /^[a-z0-9][a-z0-9-]{1,40}:[0-9a-f]{8}$/u;

/** 128 bits from a CSPRNG, as 22 base64url characters. */
export const ShareId = Schema.String.check(Schema.isPattern(SHARE_ID_RE));
export type ShareId = typeof ShareId.Type;

/** 256 bits from a CSPRNG, as 43 base64url characters. It lives only in a URL fragment. */
export const DocKey = Schema.String.check(Schema.isPattern(DOC_KEY_RE));
export type DocKey = typeof DocKey.Type;

export const PublicSlug = Schema.String.check(Schema.isPattern(PUBLIC_SLUG_RE));
export type PublicSlug = typeof PublicSlug.Type;

const Base64Url = Schema.String.check(Schema.isPattern(BASE64URL_RE));
const Sha256Hex = Schema.String.check(Schema.isPattern(SHA256_HEX_RE));
export const Kid = Schema.String.check(Schema.isPattern(KID_RE));
export const Host = Schema.String.check(Schema.isPattern(HOST_RE));
export const SandboxOrigin = Schema.String.check(Schema.isPattern(SANDBOX_ORIGIN_RE));
export const FindingToken = Schema.String.check(Schema.isPattern(FINDING_RE));

// --- TTL ---------------------------------------------------------------------------------------

export const DEFAULT_TTL = "14d";
export const MAX_TTL_DAYS = 90;
const TTL_RE = /^(none|[1-9][0-9]{0,2}d)$/u;
const SECONDS_PER_DAY = 86_400;

/** `14d` by default, at most `90d`, or an explicit `none`. */
export const TtlSpec = Schema.String.check(
  Schema.isPattern(TTL_RE),
  Schema.makeFilter((text: string) =>
    text === "none" || Number.parseInt(text, 10) <= MAX_TTL_DAYS
      ? undefined
      : `The longest time to live is ${MAX_TTL_DAYS}d.`,
  ),
);
export type TtlSpec = typeof TtlSpec.Type;

/** Seconds for a valid spec, `null` for `none`, `undefined` for an invalid spec. */
export const ttlSeconds = (spec: string): number | null | undefined => {
  if (!TTL_RE.test(spec)) return undefined;
  if (spec === "none") return null;
  const days = Number.parseInt(spec, 10);
  return days <= MAX_TTL_DAYS ? days * SECONDS_PER_DAY : undefined;
};

// --- Envelope ----------------------------------------------------------------------------------

export const ENVELOPE_FORMAT = "pb-e2ee-v1";
export const ARCHIVE_FORMAT = "pb-archive-v1";
export const ARCHIVE_CONTENT_TYPE = "application/vnd.pressbed.archive+json";
export const PBKDF2_ITERATIONS = 600_000;

/** What the Ed25519 signature covers. Hashes are lowercase hex SHA-256. */
export const PbManifest = Schema.Struct({
  shareId: ShareId,
  version: Schema.Literal(1),
  mode: Schema.Literal("e2ee"),
  payloadSha256: Sha256Hex,
  aadSha256: Sha256Hex,
  publishedAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  kid: Kid,
});
export type PbManifest = typeof PbManifest.Type;

export const PbEnvelopeV1 = Schema.Struct({
  fmt: Schema.Literal(ENVELOPE_FORMAT),
  shareId: ShareId,
  version: Schema.Literal(1),
  mode: Schema.Literal("e2ee"),
  expiresAt: Schema.NullOr(Schema.String),
  passphrase: Schema.Boolean,
  contentType: Schema.Literal(ARCHIVE_CONTENT_TYPE),
  salt: Base64Url,
  pbkdf2Salt: Schema.optionalKey(Base64Url),
  pbkdf2Iterations: Schema.optionalKey(Schema.Int),
  iv: Base64Url,
  padded: Schema.Boolean,
  ciphertext: Base64Url,
  manifest: PbManifest,
  signature: Base64Url,
  kid: Kid,
});
export type PbEnvelopeV1 = typeof PbEnvelopeV1.Type;

export const ExternalLink = Schema.Struct({ label: Schema.String, href: Schema.String });
export type ExternalLink = typeof ExternalLink.Type;

/** The plaintext of an envelope. External links live here so no URL leaks in plaintext HTML. */
export const ArchivePayloadV1 = Schema.Struct({
  format: Schema.Literal(ARCHIVE_FORMAT),
  entry: Schema.String,
  pages: Schema.Record(Schema.String, Schema.String),
  externalLinks: Schema.Array(ExternalLink),
});
export type ArchivePayloadV1 = typeof ArchivePayloadV1.Type;

// --- Config ------------------------------------------------------------------------------------

export const PublicKeyEntry = Schema.Struct({ kid: Kid, publicKey: Base64Url });
export type PublicKeyEntry = typeof PublicKeyEntry.Type;

/**
 * The operator config, `~/.config/pressbed-public/config.json`. `signing` and `cloudflare` are
 * optional so an offline machine can still `open` and `export-capsule`. No token lives here: the
 * Cloudflare token comes from `CLOUDFLARE_API_TOKEN`.
 */
export const PublicConfig = Schema.Struct({
  hosts: Schema.Struct({ s: Host, share: Host }),
  /** Alias hosts that redirect to `hosts.share`, such as `s.example.com` when `share.example.com` is canonical. */
  aliasHosts: Schema.optionalKey(Schema.Array(Host)),
  /** Separate-origin static runner (`https://pressbed-sandbox.pages.dev`) for embedded JS. */
  sandboxOrigin: Schema.optionalKey(SandboxOrigin),
  publicKeys: Schema.Array(PublicKeyEntry),
  scannerRulesPath: Schema.optionalKey(Schema.String),
  signing: Schema.optionalKey(Schema.Struct({ kid: Kid, keyFile: Schema.String })),
  cloudflare: Schema.optionalKey(
    Schema.Struct({ accountId: Schema.String, project: Schema.String }),
  ),
});
export type PublicConfig = typeof PublicConfig.Type;
export const PublicConfigJson = Schema.fromJsonString(PublicConfig);

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/u;

/** The origin of a configured host: `http://` for loopback test hosts, `https://` otherwise. */
export const originForHost = (host: string): string =>
  `${LOOPBACK_HOST_RE.test(host) ? "http" : "https"}://${host}`;

/** Every configured share host (primary plus alias hosts), deduplicated and lower-cased. */
export const allShareHosts = (config: PublicConfig): ReadonlyArray<string> => [
  ...new Set(
    [config.hosts.share, config.hosts.s, ...(config.aliasHosts ?? [])].map((host) =>
      host.toLowerCase(),
    ),
  ),
];

/** Every parent origin allowed to embed the cross-origin sandbox runner. */
export const allowedParentOrigins = (config: PublicConfig): ReadonlyArray<string> =>
  allShareHosts(config).map(originForHost).sort();

/** Alias hosts (excluding `hosts.share`) that should redirect to `hosts.share`. */
export const redirectAliasHosts = (config: PublicConfig): ReadonlyArray<string> => {
  const canonical = config.hosts.share.toLowerCase();
  return [
    ...new Set(
      (config.aliasHosts ?? []).map((host) => host.toLowerCase()).filter((h) => h !== canonical),
    ),
  ].sort();
};

/** The canonical redirect target when `aliasHosts` are configured, else `undefined`. */
export const canonicalRedirectHost = (config: PublicConfig): string | undefined =>
  redirectAliasHosts(config).length > 0 ? config.hosts.share.toLowerCase() : undefined;

// --- Ledger ------------------------------------------------------------------------------------

/** A key of `PublicConfig.hosts`. */
export const HostKey = Schema.Literals(["s", "share"]);
export type HostKey = typeof HostKey.Type;

export const EntryStatus = Schema.Literals(["active", "revoking", "tombstoned", "dropped"]);
export type EntryStatus = typeof EntryStatus.Type;

/** One share. It never stores `K_doc` or a passphrase. */
export const LedgerEntry = Schema.Struct({
  shareId: ShareId,
  mode: Schema.Literals(["e2ee", "public"]),
  slug: Schema.optionalKey(PublicSlug),
  canonicalPath: Schema.String,
  manifestPaths: Schema.Array(Schema.String),
  status: EntryStatus,
  version: Schema.Int,
  publishedAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.optionalKey(Schema.String),
  tombstoneUntil: Schema.optionalKey(Schema.String),
  /** True once a deployment that carries the inert bytes for this share went live. */
  tombstoneDeployed: Schema.optionalKey(Schema.Boolean),
  deploymentIds: Schema.Array(Schema.String),
  manifestSha256: Sha256Hex,
  kid: Kid,
  allowedFindings: Schema.optionalKey(Schema.Array(FindingToken)),
  /** The server draft this share was published from. Absent for a CLI share. */
  draftId: Schema.optionalKey(Schema.String),
  draftVersion: Schema.optionalKey(Schema.Int),
  /** Which configured host serves the share. Absent means the mode default. */
  hostKey: Schema.optionalKey(HostKey),
  /** True when the e2ee envelope also needs a passphrase. The passphrase itself is never kept. */
  hasPassphrase: Schema.optionalKey(Schema.Boolean),
  createdByAccountId: Schema.optionalKey(Schema.String),
});
export type LedgerEntry = typeof LedgerEntry.Type;

export const Ledger = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(LedgerEntry),
});
export type Ledger = typeof Ledger.Type;
export const LedgerJson = Schema.fromJsonString(Ledger);
export const EMPTY_LEDGER: Ledger = { version: 1, entries: [] };

export const PbEnvelopeJson = Schema.fromJsonString(PbEnvelopeV1);
