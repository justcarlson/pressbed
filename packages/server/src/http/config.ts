/**
 * Command-line and environment configuration for `pressbed-server`.
 *
 * Port of `parse_args`, `build_auth_config` and `load_session_secret` in `tailplan_server.py`.
 * Every flag keeps its name and every `PRESSBED_*` env var keeps its `TAILPLAN_*` alias, through
 * `resolveEnv`. A bad value fails with `ConfigError`, which `main.ts` prints and maps to exit 2.
 */
/* oxlint-disable no-control-regex, executor/no-try-catch-or-throw, executor/no-unknown-error-message -- argv, URL and file-read boundary: Python argparse and urlparse semantics, platform error text */
import { Brand, Oidc, PreviewPngV2, Schemas } from "@pressbed/core";
import { Effect, FileSystem, Path, Schema } from "effect";
import { homedir } from "node:os";
import { AuthConfig, RBACPolicy } from "../store/rbac.ts";
import {
  DEFAULT_MAX_HANDLERS,
  DEFAULT_READ_TIMEOUT,
  DEFAULT_SESSION_TTL,
  MAX_SESSION_TTL,
  MIN_SESSION_TTL,
  constantTimeEqual,
  parseAllowedLogins,
  parseAuthModes,
} from "./security.ts";
import { loadPublicShareSettings } from "./public-share-config.ts";
import { bootstrapToken } from "./token-bootstrap.ts";
import type { PublicShareSettings } from "./public-share-config.ts";

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  message: Schema.String,
  /** Process exit status: 2 for a usage error (argparse), 1 for a runtime refusal. */
  exitCode: Schema.Number,
}) {}

const usage = (message: string) => new ConfigError({ message, exitCode: 2 });
const refusal = (message: string) => new ConfigError({ message, exitCode: 1 });

export const DEFAULT_VIEWER_404_LIMIT = 30;
export const OIDC_DEFAULT_SCOPES = "openid profile email groups";

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly proxyHost: string | undefined;
  readonly proxyPort: number | undefined;
  readonly dataDir: string;
  /** The bootstrap upload token. */
  readonly token: string;
  /** A dedicated cookie signing secret, or undefined to derive one from the token. */
  readonly sessionSecret: string | undefined;
  /** The configured public origin, with no trailing slash. Empty when `auto` or unset. */
  readonly baseUrl: string;
  readonly autoBaseUrl: boolean;
  readonly trustTailscale: boolean;
  readonly tailscaleViewer: boolean;
  readonly ownerLogin: string;
  readonly allowedLogins: ReadonlySet<string>;
  readonly viewer404Limit: number;
  readonly allowAnonymousUploads: boolean;
  /** Start with the write fence on (`PRESSBED_READ_ONLY=1` or `TAILPLAN_READ_ONLY=1`). */
  readonly readOnly: boolean;
  readonly uploadIpLimit: number;
  readonly uploadKeyLimit: number;
  readonly redirectViewBaseUrl: string;
  readonly auth: AuthConfig;
  readonly oidc: Oidc.OidcConfig | undefined;
  readonly readTimeoutSeconds: number;
  readonly maxHandlers: number;
  /** The share-card renderer (`PRESSBED_PREVIEW_RENDERER`). Server-only; default `pressbed-v3`, `pressbed-v2` and `classic-v1` roll back. */
  readonly previewRenderer: PreviewPngV2.PreviewRendererVersion;
  /** Internet links (`PRESSBED_PUBLIC_*`). Absent when the feature is off. */
  readonly publicShare?: PublicShareSettings | undefined;
}

const PREVIEW_RENDERER_DEFAULT: PreviewPngV2.PreviewRendererVersion = "pressbed-v3";
const decodePreviewRenderer = Schema.decodeUnknownEffect(PreviewPngV2.PreviewRendererVersion);

// --- Flag parsing ------------------------------------------------------------------------------

interface FlagSpec {
  readonly name: string;
  readonly boolean: boolean;
}

const FLAGS: ReadonlyArray<FlagSpec> = [
  ...[
    "host",
    "port",
    "proxy-host",
    "proxy-port",
    "data-dir",
    "token-file",
    "session-secret-file",
    "base-url",
    "owner-login",
    "allowed-logins",
    "viewer-404-limit",
    "upload-ip-limit",
    "upload-key-limit",
    "redirect-view-base-url",
    "auth-modes",
    "oidc-issuer",
    "oidc-client-id",
    "oidc-client-secret-file",
    "oidc-scopes",
    "oidc-groups-claim",
    "oidc-link-emails",
    "session-ttl-seconds",
    "rbac-policy-file",
    "viewer-auth-mode",
    "max-visibility",
    "read-timeout",
    "max-handlers",
  ].map((name) => ({ name, boolean: false })),
  ...[
    "trust-tailscale-identity",
    "tailscale-viewer",
    "allow-anonymous-uploads",
    "oidc-allow-private-issuer",
  ].map((name) => ({ name, boolean: true })),
];

/** The flag names, for the `--help` text. Each takes a value unless it is in `BOOLEAN_FLAG_NAMES`. */
export const VALUE_FLAG_NAMES: ReadonlyArray<string> = FLAGS.filter((flag) => !flag.boolean).map(
  (flag) => flag.name,
);
export const BOOLEAN_FLAG_NAMES: ReadonlyArray<string> = FLAGS.filter((flag) => flag.boolean).map(
  (flag) => flag.name,
);

/** Split argv into raw flag values. Accepts `--flag value` and `--flag=value`. */
export const splitFlags = (
  argv: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, string>, ConfigError> =>
  Effect.gen(function* () {
    const values = new Map<string, string>();
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index] ?? "";
      if (!arg.startsWith("--")) {
        return yield* usage(`unrecognized arguments: ${arg}`);
      }
      const equals = arg.indexOf("=");
      const name = (equals < 0 ? arg : arg.slice(0, equals)).slice(2);
      const spec = FLAGS.find((flag) => flag.name === name);
      if (spec === undefined) {
        return yield* usage(`unrecognized arguments: ${arg}`);
      }
      if (spec.boolean) {
        if (equals >= 0) {
          return yield* usage(`argument --${name}: ignored explicit argument`);
        }
        values.set(name, "1");
        continue;
      }
      if (equals >= 0) {
        values.set(name, arg.slice(equals + 1));
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith("--") && next.length > 2)) {
        return yield* usage(`argument --${name}: expected one argument`);
      }
      values.set(name, next);
      index += 1;
    }
    return values;
  });

const parseInteger = (flag: string, text: string): Effect.Effect<number, ConfigError> =>
  /^\s*[+-]?\d+\s*$/.test(text)
    ? Effect.succeed(Number.parseInt(text, 10))
    : Effect.fail(usage(`argument --${flag}: invalid int value: '${text}'`));

const parsePort = (flag: string, text: string): Effect.Effect<number, ConfigError> =>
  Effect.gen(function* () {
    if (!/^\s*[+-]?\d+\s*$/.test(text)) {
      return yield* usage(`argument --${flag}: must be an integer TCP port`);
    }
    const port = Number.parseInt(text, 10);
    if (port < 1 || port > 65_535) {
      return yield* usage(`argument --${flag}: must be between 1 and 65535`);
    }
    return port;
  });

/** A comma-separated list of email addresses, lower-cased and de-duplicated. A bad one is a usage error. */
export const parseEmailList = (
  name: string,
  text: string,
): Effect.Effect<ReadonlyArray<string>, ConfigError> =>
  Effect.gen(function* () {
    const emails: Array<string> = [];
    for (const item of text.split(",")) {
      const email = item.trim().toLowerCase();
      if (email === "") {
        continue;
      }
      if (!Schemas.EMAIL_RE.test(email)) {
        return yield* usage(`${name}: '${item.trim()}' is not a valid email address`);
      }
      if (!emails.includes(email)) {
        emails.push(email);
      }
    }
    return emails;
  });

/** Port of `_redirect_base_url`: an absolute HTTPS URL without credentials, query or fragment. */
export const parseRedirectBaseUrl = (value: string): Effect.Effect<string, ConfigError> =>
  Effect.gen(function* () {
    const bad = (why: string) => usage(`argument --redirect-view-base-url: ${why}`);
    if (/[\s\u0000-\u001f]/.test(value)) {
      return yield* bad("must not contain whitespace or control characters");
    }
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return yield* bad("must be an absolute HTTPS URL without credentials, query, or fragment");
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname === "" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      value.includes("?") ||
      value.includes("#") ||
      value.includes(";")
    ) {
      return yield* bad("must be an absolute HTTPS URL without credentials, query, or fragment");
    }
    return value.replace(/\/+$/, "");
  });

const home = (): string => {
  try {
    return process.env["HOME"] ?? homedir();
  } catch {
    return "/";
  }
};

const expandUser = (path: string): string =>
  path === "~" ? home() : path.startsWith("~/") ? home() + path.slice(1) : path;

// --- Config build ------------------------------------------------------------------------------

export interface LoadOptions {
  readonly environ?: Brand.Environ;
}

/**
 * Parse argv and the environment into a `ServerConfig`. Reads the token, session secret, OIDC
 * client secret and RBAC policy files, and validates every cross-flag rule.
 */
export const loadConfig = (
  argv: ReadonlyArray<string>,
  options: LoadOptions = {},
): Effect.Effect<ServerConfig, ConfigError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environ = options.environ ?? process.env;
    const flags = yield* splitFlags(argv);

    const env = (suffix: string, fallback = "") =>
      Brand.resolveEnv(suffix, { environ, default: fallback }).pipe(
        Effect.mapError((error) => usage(error.message)),
      );
    /** The flag value, else the env value, else the default. */
    const option = (flag: string, suffix: string, fallback = "") =>
      flags.has(flag) ? Effect.succeed(flags.get(flag) ?? "") : env(suffix, fallback);
    const toggle = (flag: string, suffix: string) =>
      flags.has(flag)
        ? Effect.succeed(true)
        : env(suffix).pipe(Effect.map((value) => value === "1"));

    const configDir = yield* Brand.resolveConfigDir(home()).pipe(
      Effect.catch(() => Effect.succeed(path.join(home(), Brand.CONFIG_DIR_NAME))),
    );

    const host = yield* option("host", "HOST", "127.0.0.1");
    const port = yield* parsePort("port", yield* option("port", "PORT", "9127"));
    const proxyHostText = yield* option("proxy-host", "PROXY_HOST");
    const proxyHost = proxyHostText === "" && !flags.has("proxy-host") ? undefined : proxyHostText;
    const proxyPortText = yield* option("proxy-port", "PROXY_PORT");
    const proxyPort =
      proxyPortText === "" ? undefined : yield* parsePort("proxy-port", proxyPortText);
    const dataDirText = yield* option("data-dir", "DATA_DIR");
    const dataDir = dataDirText === "" ? configDir : dataDirText;
    // An explicit token file is the flag or a non-blank env value. The implicit default is
    // resolved below, once the data directory is known.
    const explicitTokenFile = (yield* option("token-file", "TOKEN_FILE")).trim();
    const inlineToken = yield* env("TOKEN");
    const sessionSecretFileText = yield* option("session-secret-file", "SESSION_SECRET_FILE");
    const sessionSecretFile = sessionSecretFileText === "" ? undefined : sessionSecretFileText;
    const baseUrlRaw = yield* option("base-url", "BASE_URL");
    const trustTailscale = yield* toggle("trust-tailscale-identity", "TRUST_TAILSCALE_IDENTITY");
    const tailscaleViewerFlag = yield* toggle("tailscale-viewer", "TAILSCALE_VIEWER");
    const ownerLogin = yield* option("owner-login", "OWNER_LOGIN");
    const allowedLogins = parseAllowedLogins(yield* option("allowed-logins", "ALLOWED_LOGINS"));
    const viewer404Limit = yield* parseInteger(
      "viewer-404-limit",
      yield* option("viewer-404-limit", "VIEWER_404_LIMIT", String(DEFAULT_VIEWER_404_LIMIT)),
    );
    const allowAnonymousUploads = yield* toggle(
      "allow-anonymous-uploads",
      "ALLOW_ANONYMOUS_UPLOADS",
    );
    const readOnly = ["1", "true", "yes", "on"].includes(
      (yield* env("READ_ONLY")).trim().toLowerCase(),
    );
    const uploadIpLimit = yield* parseInteger(
      "upload-ip-limit",
      yield* option("upload-ip-limit", "UPLOAD_IP_LIMIT", "60"),
    );
    const uploadKeyLimit = yield* parseInteger(
      "upload-key-limit",
      yield* option("upload-key-limit", "UPLOAD_KEY_LIMIT", "30"),
    );
    const redirectText = yield* option("redirect-view-base-url", "REDIRECT_VIEW_BASE_URL");
    const redirectViewBaseUrl =
      redirectText === "" ? "" : yield* parseRedirectBaseUrl(redirectText);
    const authModesText = yield* option("auth-modes", "AUTH_MODES");
    const oidcIssuer = yield* option("oidc-issuer", "OIDC_ISSUER");
    const oidcClientId = yield* option("oidc-client-id", "OIDC_CLIENT_ID");
    const oidcSecretFileText = yield* option("oidc-client-secret-file", "OIDC_CLIENT_SECRET_FILE");
    const oidcScopes = yield* option("oidc-scopes", "OIDC_SCOPES", OIDC_DEFAULT_SCOPES);
    const oidcGroupsClaim = yield* option("oidc-groups-claim", "OIDC_GROUPS_CLAIM", "groups");
    const oidcAllowPrivate = yield* toggle(
      "oidc-allow-private-issuer",
      "OIDC_ALLOW_PRIVATE_ISSUER",
    );
    const oidcLinkEmails = yield* option("oidc-link-emails", "OIDC_LINK_EMAILS");
    const sessionTtl = yield* parseInteger(
      "session-ttl-seconds",
      yield* option("session-ttl-seconds", "SESSION_TTL_SECONDS", String(DEFAULT_SESSION_TTL)),
    );
    const rbacFileText = yield* option("rbac-policy-file", "RBAC_POLICY_FILE");
    const viewerAuthMode = yield* option("viewer-auth-mode", "VIEWER_AUTH_MODE", "network");
    const maxVisibility = yield* option("max-visibility", "MAX_VISIBILITY", "link");
    const readTimeoutText = yield* option(
      "read-timeout",
      "READ_TIMEOUT",
      String(DEFAULT_READ_TIMEOUT),
    );
    const maxHandlersText = yield* option(
      "max-handlers",
      "MAX_HANDLERS",
      String(DEFAULT_MAX_HANDLERS),
    );

    // Server-only: there is no flag, and no request input can reach this value.
    const previewRendererText = yield* env("PREVIEW_RENDERER", PREVIEW_RENDERER_DEFAULT);
    const previewRenderer = yield* decodePreviewRenderer(previewRendererText).pipe(
      Effect.mapError(() =>
        usage(
          `PRESSBED_PREVIEW_RENDERER: invalid value '${previewRendererText}' (choose from ${PreviewPngV2.PreviewRendererVersion.literals.map((name) => `'${name}'`).join(", ")})`,
        ),
      ),
    );

    const viewerModes: ReadonlyArray<string> = Schemas.VIEWER_AUTH_MODES;
    if (!viewerModes.includes(viewerAuthMode)) {
      return yield* usage(
        `argument --viewer-auth-mode: invalid choice: '${viewerAuthMode}' (choose from ${viewerModes.map((mode) => `'${mode}'`).join(", ")})`,
      );
    }
    const visibilities: ReadonlyArray<string> = Schemas.VISIBILITIES;
    if (!visibilities.includes(maxVisibility)) {
      return yield* usage(
        `argument --max-visibility: invalid choice: '${maxVisibility}' (choose from ${visibilities.map((name) => `'${name}'`).join(", ")})`,
      );
    }
    const readTimeoutSeconds = Number(readTimeoutText);
    if (!Number.isFinite(readTimeoutSeconds) || readTimeoutSeconds <= 0) {
      return yield* usage("argument --read-timeout: must be a positive number of seconds");
    }
    const maxHandlers = yield* parseInteger("max-handlers", maxHandlersText);
    if (maxHandlers <= 0) {
      return yield* usage("argument --max-handlers: must be positive");
    }
    if (sessionTtl < MIN_SESSION_TTL || sessionTtl > MAX_SESSION_TTL) {
      return yield* usage("session TTL must be between 300 seconds and 90 days");
    }
    const modes = parseAuthModes(authModesText, oidcIssuer !== "");
    if (!modes.ok) {
      return yield* usage(modes.error);
    }
    if (modes.modes.includes("oidc") && oidcIssuer === "") {
      return yield* usage("the oidc auth mode needs PRESSBED_OIDC_ISSUER");
    }
    if (uploadIpLimit < 1 || uploadKeyLimit < 1) {
      return yield* usage("upload limits must be positive");
    }
    if (viewer404Limit < 1) {
      return yield* usage("viewer 404 limit must be positive");
    }
    if (trustTailscale && proxyHost !== "127.0.0.1" && proxyHost !== "::1") {
      return yield* usage("Tailscale identity requires a loopback proxy listener");
    }
    if ((proxyHost === undefined) !== (proxyPort === undefined)) {
      return yield* usage("--proxy-host and --proxy-port must be supplied together");
    }
    if (tailscaleViewerFlag && !(trustTailscale && proxyPort !== undefined)) {
      return yield* usage(
        "--tailscale-viewer (PRESSBED_TAILSCALE_VIEWER) requires --trust-tailscale-identity " +
          "and --proxy-port: only the loopback proxy behind Tailscale Serve reads the header",
      );
    }
    if (proxyHost === "") {
      return yield* usage("--proxy-host must not be empty");
    }
    if (proxyHost !== undefined && proxyHost === host && proxyPort === port) {
      return yield* usage("proxy listener must differ from primary listener");
    }

    if (inlineToken !== "" && explicitTokenFile !== "") {
      return yield* usage(
        "PRESSBED_TOKEN and a token file (--token-file or PRESSBED_TOKEN_FILE) are both set; use one",
      );
    }
    const adminEmails = yield* parseEmailList("PRESSBED_ADMIN_EMAILS", yield* env("ADMIN_EMAILS"));
    const viewerEmails = yield* parseEmailList(
      "PRESSBED_VIEWER_EMAILS",
      yield* env("VIEWER_EMAILS"),
    );
    if ((adminEmails.length > 0 || viewerEmails.length > 0) && rbacFileText.trim() !== "") {
      return yield* usage(
        "PRESSBED_ADMIN_EMAILS and PRESSBED_VIEWER_EMAILS cannot be combined with an RBAC policy file; use one",
      );
    }

    // Files. The token is required; the others are optional.
    const readText = (file: string, onFail: (cause: string) => ConfigError) =>
      fs.readFileString(expandUser(file)).pipe(Effect.mapError((error) => onFail(error.message)));
    // The token comes from, in order: PRESSBED_TOKEN, an explicit file (a missing or empty file
    // fails closed, and never falls back to a new token), the data-dir file of an earlier run, the
    // old `~/.pressbed/token` default, or a new random token that is stored in the data dir.
    let token: string;
    if (inlineToken !== "") {
      token = inlineToken;
    } else if (explicitTokenFile !== "") {
      token = (yield* readText(explicitTokenFile, (cause) =>
        refusal(`cannot read token file: ${cause}`),
      )).trim();
      if (token === "") {
        return yield* refusal("empty token file");
      }
    } else {
      const dataDirPath = expandUser(dataDir);
      const legacyTokenFile = path.join(configDir, "token");
      const dataDirTokenFile = path.join(dataDirPath, "token");
      const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
      const useLegacyFile =
        legacyTokenFile !== dataDirTokenFile &&
        !(yield* exists(dataDirTokenFile)) &&
        (yield* exists(legacyTokenFile));
      if (useLegacyFile) {
        token = (yield* readText(legacyTokenFile, (cause) =>
          refusal(`cannot read token file: ${cause}`),
        )).trim();
        if (token === "") {
          return yield* refusal("empty token file");
        }
      } else {
        const boot = yield* bootstrapToken(dataDirPath).pipe(
          Effect.mapError((error) => refusal(error.message)),
        );
        // The path only: the token never reaches a log.
        yield* Effect.sync(() => process.stderr.write(`Bootstrap token stored at ${boot.path}\n`));
        token = boot.token;
      }
    }

    let sessionSecret: string | undefined;
    {
      const inlineSecret = yield* env("SESSION_SECRET");
      let secret: string | undefined;
      let origin = "";
      if (sessionSecretFile !== undefined) {
        secret = (yield* readText(sessionSecretFile, (cause) =>
          refusal(`cannot read session secret file: ${cause}`),
        )).trim();
        origin = "session secret file";
      } else if (inlineSecret.trim() !== "") {
        secret = inlineSecret.trim();
        origin = "PRESSBED_SESSION_SECRET";
      }
      if (secret !== undefined) {
        if (secret === "") {
          return yield* refusal("empty session secret file");
        }
        if (constantTimeEqual(secret, token)) {
          return yield* refusal(`${origin} must differ from the upload token`);
        }
        sessionSecret = secret;
      }
    }

    const policy =
      adminEmails.length > 0 || viewerEmails.length > 0
        ? RBACPolicy.fromEmails({ admins: adminEmails, viewers: viewerEmails })
        : yield* RBACPolicy.load(rbacFileText === "" ? null : expandUser(rbacFileText)).pipe(
            Effect.mapError((error) => refusal(error.message)),
          );

    let oidc: Oidc.OidcConfig | undefined;
    if (oidcIssuer !== "") {
      if (sessionSecret === undefined) {
        return yield* refusal(
          "OIDC needs a dedicated session secret (PRESSBED_SESSION_SECRET_FILE)",
        );
      }
      if (oidcClientId === "") {
        return yield* refusal("OIDC needs PRESSBED_OIDC_CLIENT_ID");
      }
      const clientSecret =
        oidcSecretFileText !== ""
          ? (yield* readText(oidcSecretFileText, (cause) =>
              refusal(`cannot read the OIDC client secret file: ${cause}`),
            )).trim()
          : (yield* env("OIDC_CLIENT_SECRET")).trim();
      if (clientSecret === "") {
        return yield* refusal(
          "OIDC needs PRESSBED_OIDC_CLIENT_SECRET_FILE or PRESSBED_OIDC_CLIENT_SECRET",
        );
      }
      oidc = {
        issuer: oidcIssuer,
        clientId: oidcClientId,
        clientSecret,
        scopes: oidcScopes,
        groupsClaim: oidcGroupsClaim,
        allowPrivate: oidcAllowPrivate,
      };
    }

    const auth = new AuthConfig({
      modes: modes.modes,
      policy,
      viewerMode: viewerAuthMode,
      maxVisibility,
      sessionTtl,
      linkEmails: oidcLinkEmails
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item !== ""),
    });

    const publicShare = yield* loadPublicShareSettings({
      env: (suffix) => env(suffix),
      fail: (message) => refusal(message),
      dataDir: expandUser(dataDir),
      expand: expandUser,
    });

    const autoBaseUrl = baseUrlRaw.trim().toLowerCase() === "auto";
    return {
      host,
      port,
      proxyHost,
      proxyPort,
      dataDir: expandUser(dataDir),
      token,
      sessionSecret,
      baseUrl: autoBaseUrl ? "" : baseUrlRaw.replace(/\/+$/, ""),
      autoBaseUrl,
      trustTailscale,
      tailscaleViewer: tailscaleViewerFlag && trustTailscale,
      ownerLogin,
      allowedLogins,
      viewer404Limit,
      allowAnonymousUploads,
      readOnly,
      uploadIpLimit,
      uploadKeyLimit,
      redirectViewBaseUrl,
      auth,
      oidc,
      readTimeoutSeconds,
      maxHandlers,
      previewRenderer,
      publicShare,
    } satisfies ServerConfig;
  });
