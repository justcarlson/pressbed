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
 *
 * Each also reads its `TAILPLAN_*` alias.
 */
import type { Environ } from "@pressbed/core/brand";
import { PreviewRendererVersion } from "@pressbed/core/preview-png-v2";
import { Option, Schema } from "effect";
import { AuthConfig } from "@pressbed/server/portable";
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

const truthy = (value: string): boolean =>
  ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());

/** One setting by suffix, from `PRESSBED_<suffix>` or `TAILPLAN_<suffix>`. */
export const setting = (environ: Environ, suffix: string): string => {
  const primary = environ[`PRESSBED_${suffix}`];
  const legacy = environ[`TAILPLAN_${suffix}`];
  return (primary ?? legacy ?? "").trim();
};

const decodePreviewRenderer = Schema.decodeUnknownOption(PreviewRendererVersion);

/** The share-card renderer: `PRESSBED_PREVIEW_RENDERER`, default `pressbed-v3`. None when invalid. */
const previewRendererOf = (environ: Environ): Option.Option<PreviewRendererVersion> => {
  const text = setting(environ, "PREVIEW_RENDERER");
  return decodePreviewRenderer(text === "" ? "pressbed-v3" : text);
};

export interface AccessSettings {
  readonly team: string;
  readonly audience: string;
}

/** The Access settings, or `undefined` when Access is not set up. */
export const accessSettings = (environ: Environ): AccessSettings | undefined => {
  const team = setting(environ, "ACCESS_TEAM")
    .replace(/^https?:\/\//u, "")
    .replace(/\/+$/u, "");
  const audience = setting(environ, "ACCESS_AUD");
  return team === "" || audience === "" ? undefined : { team, audience };
};

/** Why the bindings cannot start a server, or `undefined` when they can. */
export const configProblem = (environ: Environ): string | undefined => {
  const token = setting(environ, "TOKEN");
  if (token === "") {
    return "PRESSBED_TOKEN is not set.";
  }
  const secret = setting(environ, "SESSION_SECRET");
  if (secret !== "" && secret === token) {
    return "PRESSBED_SESSION_SECRET must differ from PRESSBED_TOKEN.";
  }
  if (Option.isNone(previewRendererOf(environ))) {
    return "PRESSBED_PREVIEW_RENDERER must be pressbed-v3, pressbed-v2 or classic-v1.";
  }
  const hasTeam = setting(environ, "ACCESS_TEAM") !== "";
  const hasAud = setting(environ, "ACCESS_AUD") !== "";
  if (hasTeam !== hasAud) {
    return "PRESSBED_ACCESS_TEAM and PRESSBED_ACCESS_AUD must be set together.";
  }
  return undefined;
};

/** The `ServerConfig` for a Worker. Call `configProblem` first. */
export const serverConfigFromEnv = (environ: Environ): ServerConfig => {
  const token = setting(environ, "TOKEN");
  const secret = setting(environ, "SESSION_SECRET");
  const baseUrl = setting(environ, "BASE_URL").replace(/\/+$/u, "");
  const access = accessSettings(environ);
  const allowed = setting(environ, "ALLOWED_LOGINS")
    .split(",")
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
    ownerLogin: setting(environ, "OWNER_LOGIN"),
    allowedLogins: new Set(allowed),
    viewer404Limit: 30,
    allowAnonymousUploads: truthy(setting(environ, "ALLOW_ANONYMOUS_UPLOADS")),
    readOnly: truthy(setting(environ, "READ_ONLY")),
    uploadIpLimit: 60,
    uploadKeyLimit: 30,
    redirectViewBaseUrl: "",
    auth: new AuthConfig(),
    oidc: undefined,
    readTimeoutSeconds: 30,
    maxHandlers: 64,
    previewRenderer: Option.getOrElse(previewRendererOf(environ), () => "pressbed-v3" as const),
  };
};
