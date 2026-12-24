/**
 * The Worker's bindings and the `ServerConfig` that they make.
 *
 * Secrets are Worker secrets (`wrangler secret put`), never `vars`:
 *
 *   PRESSBED_TOKEN            the bootstrap (admin) upload token. Required.
 *   PRESSBED_SESSION_SECRET   a dedicated cookie secret. Optional; it must differ from the token.
 *   PRESSBED_BASE_URL         the public origin, such as `https://pressbed.example.com`.
 *   PRESSBED_READ_ONLY        `1` starts with the write fence on.
 *   PRESSBED_ALLOW_ANONYMOUS_UPLOADS  `1` lets an anonymous client upload.
 *   PRESSBED_ACCESS_TEAM      the Cloudflare Access team domain, `<team>.cloudflareaccess.com`.
 *   PRESSBED_ACCESS_AUD       the Access application's AUD tag.
 *   PRESSBED_OWNER_LOGIN      the Access email that owns this instance.
 *   PRESSBED_ALLOWED_LOGINS   comma-separated Access emails that may sign in. Empty allows any.
 *   PRESSBED_AUDIT_HMAC_KEY   the key for the audit `actor_hash`.
 *   PRESSBED_PREVIEW_RENDERER the share-card renderer: `pressbed-v3` (default), `pressbed-v2` or `classic-v1` (rollback).
 *   PRESSBED_SITE_TITLE       the name that pages show. At most 60 characters. Default `Pressbed`.
 *   PRESSBED_ACCENT_PALETTE   a Pigment palette id for the accent. Empty keeps the built-in accent.
 *
 *   PRESSBED_SITE_BASE_URL    the origin of the cookie-less site listener, such as
 *                             `https://sites.example.com`. It must differ from the origin of
 *                             `PRESSBED_BASE_URL`, and the same Worker must answer on it. With it
 *                             unset, artifacts stay static: the control origin shows no frame and
 *                             the Worker serves no `/c/` or `/_/` path.
 *   PRESSBED_INTERACTIVE_CDN  `off` (default) or `allowlist`: the second gate for a third-party
 *                             script origin in an artifact. The allowlist is empty, so both stay off.
 *
 * `PRESSBED_SITE_HOST`, `PRESSBED_SITE_PORT` and `PRESSBED_SITE_SANDBOX_MODE` are Node only: a Worker
 * answers the site origin on the one listener it has, by host name, and it always sandboxes
 * (`opaque`). `serverConfigFromEnv` leaves the first two `undefined` and pins the mode.
 *
 * Each also reads its `TAILPLAN_*` alias, through `resolveEnv` like the Node server: values are
 * trimmed, a legacy name warns once, and two names with different values stop the start with a
 * configuration error (a 503), not a crash.
 */
import { resolveEnv } from "@pressbed/core/brand";
import type { Environ, EnvConflictError } from "@pressbed/core/brand";
import { PreviewRendererVersion } from "@pressbed/core/preview-png-v2";
import { Effect, Option, Schema } from "effect";
import { AuthConfig, PALETTE_IDS, isOnFlag } from "@pressbed/server/portable";
import type { R2BucketLike, ServerConfig } from "@pressbed/server/portable";

export interface Env {
  readonly PRESSBED: DurableObjectNamespaceLike;
  /** An optional R2 bucket. When bound, page objects go to R2 and metadata stays in the DO. */
  readonly BLOBS?: R2BucketLike | undefined;
  readonly [name: string]: unknown;
}

/** The part of a `DurableObjectNamespace` that the Worker uses. */
export interface DurableObjectNamespaceLike {
  readonly idFromName: (name: string) => unknown;
  readonly get: (id: unknown) => { readonly fetch: (request: Request) => Promise<Response> };
}

/** Every string binding, for the brand-aware lookup. */
export const stringBindings = (env: Env): Environ => {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string") {
      out[name] = value;
    }
  }
  return out;
};

/** The suffixes that the Worker reads. Each one goes through `resolveEnv`, so each is trimmed. */
export const SUFFIXES = [
  "TOKEN",
  "SESSION_SECRET",
  "BASE_URL",
  "READ_ONLY",
  "ALLOW_ANONYMOUS_UPLOADS",
  "ACCESS_TEAM",
  "ACCESS_AUD",
  "OWNER_LOGIN",
  "ALLOWED_LOGINS",
  "AUDIT_HMAC_KEY",
  "PREVIEW_RENDERER",
  "BLOB_DIR",
  "MAX_BLOB_BYTES",
  "STORAGE_QUOTA_BYTES",
  "TRASH_RETENTION_DAYS",
  "BLOB_GC_GRACE_SECONDS",
  "SITE_TITLE",
  "ACCENT_PALETTE",
  "SITE_BASE_URL",
  "INTERACTIVE_CDN",
] as const;

/** A Worker request body cannot pass 100 MiB, so a larger blob limit cannot be reached. */
export const WORKER_MAX_BLOB_BYTES = 100 * 1024 * 1024;

const INTEGER_RE = /^[0-9]{1,15}$/u;

/** A non-negative integer setting: `fallback` when blank, `undefined` when it is not a number. */
const countOf = (text: string, fallback: number): number | undefined =>
  text === "" ? fallback : INTEGER_RE.test(text) ? Number.parseInt(text, 10) : undefined;

type Suffix = (typeof SUFFIXES)[number];
type Settings = Readonly<Record<Suffix, string>>;

/** A Worker has no `process.stderr`: a legacy name warns once per isolate through the console. */
const warnLegacy = (message: string): Effect.Effect<void> =>
  Effect.sync(() => {
    console.warn(message);
  });

/** Every setting, or an `EnvConflictError` when a `PRESSBED_` and a `TAILPLAN_` name disagree. */
const readSettings = (environ: Environ): Effect.Effect<Settings, EnvConflictError> =>
  Effect.forEach(SUFFIXES, (suffix) =>
    resolveEnv(suffix, { environ, warn: warnLegacy }).pipe(
      Effect.map((value) => [suffix, value] as const),
    ),
  ).pipe(Effect.map((pairs) => Object.fromEntries(pairs) as Settings));

/** The settings of bindings that `configProblem` accepted. A conflict here is a bug, so it dies. */
const settingsOf = (environ: Environ): Settings =>
  // Sync runtime edge: startApp calls configProblem first, which turns a conflict into a 503.
  Effect.runSync(readSettings(environ));

const decodePreviewRenderer = Schema.decodeUnknownOption(PreviewRendererVersion);

/** The share-card renderer: `PRESSBED_PREVIEW_RENDERER`, default `pressbed-v3`. None when invalid. */
const previewRendererOf = (settings: Settings): Option.Option<PreviewRendererVersion> =>
  decodePreviewRenderer(
    settings.PREVIEW_RENDERER === "" ? "pressbed-v3" : settings.PREVIEW_RENDERER,
  );

export interface AccessSettings {
  readonly team: string;
  readonly audience: string;
}

const accessOf = (settings: Settings): AccessSettings | undefined => {
  const team = settings.ACCESS_TEAM.replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
  const audience = settings.ACCESS_AUD;
  return team === "" || audience === "" ? undefined : { team, audience };
};

/** The Access settings, or `undefined` when Access is not set up. */
export const accessSettings = (environ: Environ): AccessSettings | undefined =>
  accessOf(settingsOf(environ));

/** The key for the audit `actor_hash`, or `""` when none is set. */
export const auditHmacKey = (environ: Environ): string => settingsOf(environ).AUDIT_HMAC_KEY;

/** The site origin with no trailing slash, `""` when unset, `undefined` when it is not an origin. */
const siteOriginOf = (text: string): string | undefined => {
  if (text === "") {
    return "";
  }
  const url = URL.parse(text);
  const plain =
    url !== null &&
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    (url.pathname === "" || url.pathname === "/");
  return plain ? url.origin : undefined;
};

/** True when the site origin is the control origin: one origin cannot be both. */
const sharesOrigin = (site: string, baseUrl: string): boolean =>
  site !== "" && URL.parse(baseUrl)?.origin === site;

const problemOf = (settings: Settings): string | undefined => {
  const token = settings.TOKEN;
  if (token === "") {
    return "PRESSBED_TOKEN is not set.";
  }
  const secret = settings.SESSION_SECRET;
  if (secret !== "" && secret === token) {
    return "PRESSBED_SESSION_SECRET must differ from PRESSBED_TOKEN.";
  }
  if (Option.isNone(previewRendererOf(settings))) {
    return "PRESSBED_PREVIEW_RENDERER must be pressbed-v3, pressbed-v2 or classic-v1.";
  }
  for (const [suffix, text] of [
    ["MAX_BLOB_BYTES", settings.MAX_BLOB_BYTES],
    ["STORAGE_QUOTA_BYTES", settings.STORAGE_QUOTA_BYTES],
    ["TRASH_RETENTION_DAYS", settings.TRASH_RETENTION_DAYS],
    ["BLOB_GC_GRACE_SECONDS", settings.BLOB_GC_GRACE_SECONDS],
  ] as const) {
    if (countOf(text, 0) === undefined) {
      return `PRESSBED_${suffix} must be a whole number.`;
    }
  }
  const palette = settings.ACCENT_PALETTE.toLowerCase();
  if (palette !== "" && !PALETTE_IDS.includes(palette)) {
    return `PRESSBED_ACCENT_PALETTE must be one of ${PALETTE_IDS.join(", ")}.`;
  }
  const site = siteOriginOf(settings.SITE_BASE_URL);
  if (site === undefined) {
    return "PRESSBED_SITE_BASE_URL must be an https origin with no path.";
  }
  if (sharesOrigin(site, settings.BASE_URL)) {
    return "PRESSBED_SITE_BASE_URL must differ from PRESSBED_BASE_URL.";
  }
  const cdn = settings.INTERACTIVE_CDN.toLowerCase();
  if (cdn !== "" && cdn !== "off" && cdn !== "allowlist") {
    return "PRESSBED_INTERACTIVE_CDN must be off or allowlist.";
  }
  const hasTeam = settings.ACCESS_TEAM !== "";
  const hasAud = settings.ACCESS_AUD !== "";
  if (hasTeam !== hasAud) {
    return "PRESSBED_ACCESS_TEAM and PRESSBED_ACCESS_AUD must be set together.";
  }
  return undefined;
};

/**
 * Why the bindings cannot start a server, or `undefined` when they can. Two names for one setting
 * with different values are a configuration error, not a crash.
 */
export const configProblem = (environ: Environ): string | undefined =>
  Effect.runSync(
    readSettings(environ).pipe(
      Effect.map(problemOf),
      Effect.catchTag("EnvConflictError", (conflict) => Effect.succeed(`${conflict.message}.`)),
    ),
  );

/** The `ServerConfig` for a Worker. Call `configProblem` first. */
export const serverConfigFromEnv = (environ: Environ): ServerConfig => {
  const settings = settingsOf(environ);
  const token = settings.TOKEN;
  const secret = settings.SESSION_SECRET;
  const baseUrl = settings.BASE_URL.replace(/\/+$/u, "");
  const access = accessOf(settings);
  const allowed = settings.ALLOWED_LOGINS.split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== "");
  return {
    host: "0.0.0.0",
    port: 443,
    proxyHost: undefined,
    proxyPort: undefined,
    dataDir: "durable-object",
    token,
    sessionSecret: secret === "" ? undefined : secret,
    baseUrl,
    autoBaseUrl: false,
    // A verified Access identity is the only trusted one: the Worker sets the login header itself.
    trustTailscale: access !== undefined,
    tailscaleViewer: false,
    ownerLogin: settings.OWNER_LOGIN,
    allowedLogins: new Set(allowed),
    viewer404Limit: 30,
    allowAnonymousUploads: isOnFlag(settings.ALLOW_ANONYMOUS_UPLOADS),
    readOnly: isOnFlag(settings.READ_ONLY),
    uploadIpLimit: 60,
    uploadKeyLimit: 30,
    redirectViewBaseUrl: "",
    auth: new AuthConfig(),
    oidc: undefined,
    readTimeoutSeconds: 30,
    maxHandlers: 64,
    blobDir: "",
    maxBlobBytes: Math.min(
      WORKER_MAX_BLOB_BYTES,
      Math.max(1, countOf(settings.MAX_BLOB_BYTES, WORKER_MAX_BLOB_BYTES) ?? WORKER_MAX_BLOB_BYTES),
    ),
    storageQuotaBytes: countOf(settings.STORAGE_QUOTA_BYTES, 0) ?? 0,
    trashRetentionDays: countOf(settings.TRASH_RETENTION_DAYS, 30) ?? 30,
    blobGcGraceSeconds: countOf(settings.BLOB_GC_GRACE_SECONDS, 172_800) ?? 172_800,
    previewRenderer: Option.getOrElse(previewRendererOf(settings), () => "pressbed-v3" as const),
    siteTitle: settings.SITE_TITLE.slice(0, 60) || "Pressbed",
    accentPalette: settings.ACCENT_PALETTE.toLowerCase(),
    // Unset leaves artifacts static: no `/c/` listener, no frame.
    siteBaseUrl: siteOriginOf(settings.SITE_BASE_URL) || undefined,
    // A Worker has no second listener to hold a distinct host, so every site reply is sandboxed.
    siteSandboxMode: "opaque",
    interactiveCdn: settings.INTERACTIVE_CDN.toLowerCase() === "allowlist" ? "allowlist" : "off",
  };
};
