/**
 * Command-line and environment configuration for `pressbed-server`.
 *
 * Port of `parse_args`, `build_auth_config` and `load_session_secret` in `tailplan_server.py`.
 * Every flag keeps its name and every `PRESSBED_*` env var keeps its `TAILPLAN_*` alias, through
 * `resolveEnv`. A bad value fails with `ConfigError`, which `main.ts` prints and maps to exit 2.
 */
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
import { PALETTE_IDS } from "../ui/palettes.ts";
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
/** The default blob limit on Node: 5 GiB. */
export const DEFAULT_MAX_BLOB_BYTES = 5 * 1024 ** 3;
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
  /** Where content blobs live on disk. */
  readonly blobDir: string;
  /** The largest single blob, in bytes. */
  readonly maxBlobBytes: number;
  /** The most content bytes the store holds. 0 means no limit. */
  readonly storageQuotaBytes: number;
  /** Days a trashed draft stays before the sweep purges it. */
  readonly trashRetentionDays: number;
  /** Seconds an unreferenced blob stays before the sweep removes it. */
  readonly blobGcGraceSeconds: number;
  /** The share-card renderer (`PRESSBED_PREVIEW_RENDERER`). Server-only; default `pressbed-v3`, `pressbed-v2` and `classic-v1` roll back. */
  readonly previewRenderer: PreviewPngV2.PreviewRendererVersion;
  /** The name the pages show (`PRESSBED_SITE_TITLE`). Never empty. */
  readonly siteTitle: string;
  /** A Pigment palette id (`PRESSBED_ACCENT_PALETTE`), or "" for the built-in accent. */
  readonly accentPalette: string;
  /** Internet links (`PRESSBED_PUBLIC_*`). Absent when the feature is off. */
  readonly publicShare?: PublicShareSettings | undefined;
  /** The cookie-less active-site listener (Node only; a Worker leaves all four unset). */
  readonly siteHost?: string | undefined;
  readonly sitePort?: number | undefined;
  /** The origin that site links use, with no trailing slash. Empty or absent when unset. */
  readonly siteBaseUrl?: string | undefined;
  /** `opaque` sandboxes every site response. `separate-host` relies on a distinct host name. */
  readonly siteSandboxMode?: SiteSandboxMode | undefined;
  /** `off` (default) adds no third-party script origin to an artifact CSP. `allowlist` is a second gate. */
  readonly interactiveCdn?: InteractiveCdnMode | undefined;
}

export type SiteSandboxMode = "opaque" | "separate-host";
export const SITE_SANDBOX_MODES: ReadonlyArray<SiteSandboxMode> = ["opaque", "separate-host"];

export type InteractiveCdnMode = "off" | "allowlist";
export const INTERACTIVE_CDN_MODES: ReadonlyArray<InteractiveCdnMode> = ["off", "allowlist"];

const PREVIEW_RENDERER_DEFAULT: PreviewPngV2.PreviewRendererVersion = "pressbed-v3";
const decodePreviewRenderer = Schema.decodeUnknownEffect(PreviewPngV2.PreviewRendererVersion);

// --- Flag parsing ------------------------------------------------------------------------------

/** The flag names, for the `--help` text. Each takes a value unless it is in `BOOLEAN_FLAG_NAMES`. */
export const VALUE_FLAG_NAMES: ReadonlyArray<string> = [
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
  "blob-dir",
  "max-blob-bytes",
  "storage-quota-bytes",
  "trash-retention-days",
  "blob-gc-grace-seconds",
  "site-host",
  "site-port",
  "site-base-url",
  "site-sandbox-mode",
  "interactive-cdn",
];
export const BOOLEAN_FLAG_NAMES: ReadonlyArray<string> = [
  "trust-tailscale-identity",
  "tailscale-viewer",
  "allow-anonymous-uploads",
  "oidc-allow-private-issuer",
];

/** Split argv into raw flag values. Accepts `--flag value` and `--flag=value`. */
const splitFlags = (
  argv: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, string>, ConfigError> =>
  Effect.gen(function* () {
    const values = new Map<string, string>();
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index] ?? "";
      const equals = arg.indexOf("=");
      const name = (equals < 0 ? arg : arg.slice(0, equals)).slice(2);
      const boolean = BOOLEAN_FLAG_NAMES.includes(name);
      if (!arg.startsWith("--") || !(boolean || VALUE_FLAG_NAMES.includes(name))) {
        return yield* usage(`unrecognized arguments: ${arg}`);
      }
      if (boolean && equals >= 0) {
        return yield* usage(`argument --${name}: ignored explicit argument`);
      }
      const next = argv[index + 1];
      if (
        !boolean &&
        equals < 0 &&
        (next === undefined || (next.startsWith("--") && next.length > 2))
      ) {
        return yield* usage(`argument --${name}: expected one argument`);
      }
      values.set(name, boolean ? "1" : equals >= 0 ? arg.slice(equals + 1) : (next ?? ""));
      index += boolean || equals >= 0 ? 0 : 1;
    }
    return values;
  });

const parseInteger = (
  flag: string,
  text: string,
  problem = `invalid int value: '${text}'`,
): Effect.Effect<number, ConfigError> =>
  /^\s*[+-]?\d+\s*$/.test(text)
    ? Effect.succeed(Number.parseInt(text, 10))
    : Effect.fail(usage(`argument --${flag}: ${problem}`));

const parsePort = (flag: string, text: string): Effect.Effect<number, ConfigError> =>
  parseInteger(flag, text, "must be an integer TCP port").pipe(
    Effect.filterOrFail(
      (port) => port >= 1 && port <= 65_535,
      () => usage(`argument --${flag}: must be between 1 and 65535`),
    ),
  );

const quoted = (names: ReadonlyArray<string>): string =>
  names.map((name) => `'${name}'`).join(", ");

const choice = (
  flag: string,
  value: string,
  choices: ReadonlyArray<string>,
): Effect.Effect<void, ConfigError> =>
  choices.includes(value)
    ? Effect.void
    : Effect.fail(
        usage(`argument --${flag}: invalid choice: '${value}' (choose from ${quoted(choices)})`),
      );

/** A comma-separated list of email addresses, lower-cased and de-duplicated. A bad one is a usage error. */
const parseEmailList = (
  name: string,
  text: string,
): Effect.Effect<ReadonlyArray<string>, ConfigError> =>
  Effect.gen(function* () {
    const emails: Array<string> = [];
    for (const item of text.split(",")) {
      const email = item.trim().toLowerCase();
      if (email !== "" && !Schemas.EMAIL_RE.test(email)) {
        return yield* usage(`${name}: '${item.trim()}' is not a valid email address`);
      }
      if (email !== "" && !emails.includes(email)) {
        emails.push(email);
      }
    }
    return emails;
  });

/** Port of `_redirect_base_url`: an absolute HTTPS URL without credentials, query or fragment. */
const parseRedirectBaseUrl = (value: string): Effect.Effect<string, ConfigError> => {
  const bad = (why: string) => Effect.fail(usage(`argument --redirect-view-base-url: ${why}`));
  if (/\s/.test(value) || [...value].some((char) => char < " ")) {
    return bad("must not contain whitespace or control characters");
  }
  const parsed = URL.parse(value);
  return parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.hostname === "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    /[?#;]/.test(value)
    ? bad("must be an absolute HTTPS URL without credentials, query, or fragment")
    : Effect.succeed(value.replace(/\/+$/, ""));
};

/** An absolute http(s) origin for site links: no credentials, path, query or fragment. */
const parseSiteBaseUrl = (value: string): Effect.Effect<string, ConfigError> => {
  const bad = (why: string) => Effect.fail(usage(`argument --site-base-url: ${why}`));
  const parsed = URL.parse(value);
  return /\s/.test(value) ||
    parsed === null ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.hostname === "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.pathname.replace(/\/+$/, "") !== "" ||
    /[?#;]/.test(value)
    ? bad("must be an absolute http(s) origin with no path, credentials, query, or fragment")
    : Effect.succeed(value.replace(/\/+$/, ""));
};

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
    const home =
      process.env["HOME"] ?? (yield* Effect.try(homedir).pipe(Effect.orElseSucceed(() => "/")));
    const expandUser = (file: string): string =>
      file === "~" ? home : file.startsWith("~/") ? home + file.slice(1) : file;

    const env = (suffix: string, fallback = "") =>
      Brand.resolveEnv(suffix, { environ, default: fallback }).pipe(
        Effect.mapError((problem) => usage(problem.message)),
      );
    /** The flag value, else its `PRESSBED_*` env value, else the default. */
    const option = (flag: string, fallback = "") =>
      flags.has(flag)
        ? Effect.succeed(flags.get(flag) ?? "")
        : env(flag.toUpperCase().replaceAll("-", "_"), fallback);
    const toggle = (flag: string) => Effect.map(option(flag), (value) => value === "1");
    const integer = (flag: string, fallback: number) =>
      Effect.flatMap(option(flag, String(fallback)), (text) => parseInteger(flag, text));

    const configDir = yield* Brand.resolveConfigDir(home).pipe(
      Effect.catch(() => Effect.succeed(path.join(home, Brand.CONFIG_DIR_NAME))),
    );

    const host = yield* option("host", "127.0.0.1");
    const port = yield* parsePort("port", yield* option("port", "9127"));
    const proxyHostText = yield* option("proxy-host");
    const proxyHost = proxyHostText === "" && !flags.has("proxy-host") ? undefined : proxyHostText;
    const proxyPortText = yield* option("proxy-port");
    const proxyPort =
      proxyPortText === "" ? undefined : yield* parsePort("proxy-port", proxyPortText);
    const dataDir = expandUser((yield* option("data-dir")) || configDir);
    // An explicit token file is the flag or a non-blank env value. The implicit default is
    // resolved below, once the data directory is known.
    const explicitTokenFile = (yield* option("token-file")).trim();
    const inlineToken = yield* env("TOKEN");
    const sessionSecretFile = yield* option("session-secret-file");
    const baseUrlRaw = yield* option("base-url");
    const trustTailscale = yield* toggle("trust-tailscale-identity");
    const tailscaleViewerFlag = yield* toggle("tailscale-viewer");
    const ownerLogin = yield* option("owner-login");
    const allowedLogins = parseAllowedLogins(yield* option("allowed-logins"));
    const viewer404Limit = yield* integer("viewer-404-limit", DEFAULT_VIEWER_404_LIMIT);
    const allowAnonymousUploads = yield* toggle("allow-anonymous-uploads");
    const readOnly = ["1", "true", "yes", "on"].includes(
      (yield* env("READ_ONLY")).trim().toLowerCase(),
    );
    const uploadIpLimit = yield* integer("upload-ip-limit", 60);
    const uploadKeyLimit = yield* integer("upload-key-limit", 30);
    const redirectText = yield* option("redirect-view-base-url");
    const redirectViewBaseUrl =
      redirectText === "" ? "" : yield* parseRedirectBaseUrl(redirectText);
    const authModesText = yield* option("auth-modes");
    const oidcIssuer = yield* option("oidc-issuer");
    const oidcClientId = yield* option("oidc-client-id");
    const oidcSecretFileText = yield* option("oidc-client-secret-file");
    const oidcScopes = yield* option("oidc-scopes", OIDC_DEFAULT_SCOPES);
    const oidcGroupsClaim = yield* option("oidc-groups-claim", "groups");
    const oidcAllowPrivate = yield* toggle("oidc-allow-private-issuer");
    const oidcLinkEmails = yield* option("oidc-link-emails");
    const sessionTtl = yield* integer("session-ttl-seconds", DEFAULT_SESSION_TTL);
    const rbacFileText = yield* option("rbac-policy-file");
    const viewerAuthMode = yield* option("viewer-auth-mode", "network");
    const maxVisibility = yield* option("max-visibility", "link");
    const readTimeoutText = yield* option("read-timeout", String(DEFAULT_READ_TIMEOUT));
    const maxHandlersText = yield* option("max-handlers", String(DEFAULT_MAX_HANDLERS));
    const blobDirText = yield* option("blob-dir");
    const maxBlobBytes = yield* integer("max-blob-bytes", DEFAULT_MAX_BLOB_BYTES);
    const storageQuotaBytes = yield* integer("storage-quota-bytes", 0);
    const trashRetentionDays = yield* integer("trash-retention-days", 30);
    const blobGcGraceSeconds = yield* integer("blob-gc-grace-seconds", 172_800);
    // The active-site listener. Every setting is read here, so the env contract sees all four.
    const siteHostText = yield* option("site-host");
    const sitePortText = yield* option("site-port");
    const siteBaseUrlText = (yield* option("site-base-url")).trim();
    const siteSandboxText = yield* option("site-sandbox-mode");
    const interactiveCdnText = yield* option("interactive-cdn", "off");
    yield* choice("interactive-cdn", interactiveCdnText, INTERACTIVE_CDN_MODES);
    const interactiveCdn = interactiveCdnText as InteractiveCdnMode;
    const sitePort = sitePortText === "" ? undefined : yield* parsePort("site-port", sitePortText);
    const siteHost = siteHostText === "" ? undefined : siteHostText;
    const siteBaseUrl = siteBaseUrlText === "" ? "" : yield* parseSiteBaseUrl(siteBaseUrlText);
    if (siteSandboxText !== "") {
      yield* choice("site-sandbox-mode", siteSandboxText, SITE_SANDBOX_MODES);
    }
    const siteHostname = siteBaseUrl === "" ? undefined : URL.parse(siteBaseUrl)?.hostname;
    const controlHostname = baseUrlRaw === "" ? undefined : URL.parse(baseUrlRaw)?.hostname;
    const siteSandboxMode: SiteSandboxMode =
      siteSandboxText === ""
        ? siteHostname !== undefined &&
          controlHostname !== undefined &&
          siteHostname.toLowerCase() !== controlHostname.toLowerCase()
          ? "separate-host"
          : "opaque"
        : (siteSandboxText as SiteSandboxMode);

    // Server-only: there is no flag, and no request input can reach this value.
    const previewRendererText = yield* env("PREVIEW_RENDERER", PREVIEW_RENDERER_DEFAULT);
    const previewRenderer = yield* decodePreviewRenderer(previewRendererText).pipe(
      Effect.mapError(() =>
        usage(
          `PRESSBED_PREVIEW_RENDERER: invalid value '${previewRendererText}' (choose from ${quoted(PreviewPngV2.PreviewRendererVersion.literals)})`,
        ),
      ),
    );

    const siteTitle = (yield* env("SITE_TITLE")).trim().slice(0, 60) || "Pressbed";
    const accentPalette = (yield* env("ACCENT_PALETTE")).trim().toLowerCase();
    if (accentPalette !== "" && !PALETTE_IDS.includes(accentPalette)) {
      return yield* usage(
        `PRESSBED_ACCENT_PALETTE: invalid value '${accentPalette}' (choose from ${quoted(PALETTE_IDS)})`,
      );
    }

    yield* choice("viewer-auth-mode", viewerAuthMode, Schemas.VIEWER_AUTH_MODES);
    yield* choice("max-visibility", maxVisibility, Schemas.VISIBILITIES);
    const readTimeoutSeconds = Number(readTimeoutText);
    if (!Number.isFinite(readTimeoutSeconds) || readTimeoutSeconds <= 0) {
      return yield* usage("argument --read-timeout: must be a positive number of seconds");
    }
    const maxHandlers = yield* parseInteger("max-handlers", maxHandlersText);
    const modes = parseAuthModes(authModesText, oidcIssuer !== "");
    const loopbackProxy = proxyHost === "127.0.0.1" || proxyHost === "::1";
    /** Cross-flag rules, checked in order: the first broken rule is the usage error. */
    const rules: ReadonlyArray<readonly [boolean, string]> = [
      [maxHandlers <= 0, "argument --max-handlers: must be positive"],
      [maxBlobBytes < 1, "argument --max-blob-bytes: must be positive"],
      [storageQuotaBytes < 0, "argument --storage-quota-bytes: must not be negative"],
      [trashRetentionDays < 0, "argument --trash-retention-days: must not be negative"],
      [blobGcGraceSeconds < 0, "argument --blob-gc-grace-seconds: must not be negative"],
      [
        sessionTtl < MIN_SESSION_TTL || sessionTtl > MAX_SESSION_TTL,
        "session TTL must be between 300 seconds and 90 days",
      ],
      [!modes.ok, modes.ok ? "" : modes.error],
      [
        modes.ok && modes.modes.includes("oidc") && oidcIssuer === "",
        "the oidc auth mode needs PRESSBED_OIDC_ISSUER",
      ],
      [uploadIpLimit < 1 || uploadKeyLimit < 1, "upload limits must be positive"],
      [viewer404Limit < 1, "viewer 404 limit must be positive"],
      [trustTailscale && !loopbackProxy, "Tailscale identity requires a loopback proxy listener"],
      [
        (proxyHost === undefined) !== (proxyPort === undefined),
        "--proxy-host and --proxy-port must be supplied together",
      ],
      [
        tailscaleViewerFlag && !(trustTailscale && proxyPort !== undefined),
        "--tailscale-viewer (PRESSBED_TAILSCALE_VIEWER) requires --trust-tailscale-identity " +
          "and --proxy-port: only the loopback proxy behind Tailscale Serve reads the header",
      ],
      [proxyHost === "", "--proxy-host must not be empty"],
      [
        proxyHost !== undefined && proxyHost === host && proxyPort === port,
        "proxy listener must differ from primary listener",
      ],
      [
        (siteHost === undefined) !== (sitePort === undefined),
        "--site-host and --site-port must be supplied together",
      ],
      [
        sitePort !== undefined &&
          siteHost !== undefined &&
          ((siteHost === host && sitePort === port) ||
            (proxyHost !== undefined && siteHost === proxyHost && sitePort === proxyPort)),
        "site listener must differ from the primary and proxy listeners",
      ],
      [
        siteSandboxText === "separate-host" &&
          (siteHostname === undefined ||
            controlHostname === undefined ||
            siteHostname.toLowerCase() === controlHostname.toLowerCase()),
        "--site-sandbox-mode separate-host needs --site-base-url on a different host than --base-url",
      ],
      [
        inlineToken !== "" && explicitTokenFile !== "",
        "PRESSBED_TOKEN and a token file (--token-file or PRESSBED_TOKEN_FILE) are both set; use one",
      ],
    ];
    const broken = rules.find(([failed]) => failed);
    if (broken !== undefined || !modes.ok) {
      return yield* usage(broken?.[1] ?? "");
    }
    const adminEmails = yield* parseEmailList("PRESSBED_ADMIN_EMAILS", yield* env("ADMIN_EMAILS"));
    const viewerEmails = yield* parseEmailList(
      "PRESSBED_VIEWER_EMAILS",
      yield* env("VIEWER_EMAILS"),
    );
    const emailPolicy = adminEmails.length > 0 || viewerEmails.length > 0;
    if (emailPolicy && rbacFileText.trim() !== "") {
      return yield* usage(
        "PRESSBED_ADMIN_EMAILS and PRESSBED_VIEWER_EMAILS cannot be combined with an RBAC policy file; use one",
      );
    }

    // Files. The token is required; the others are optional.
    const readText = (file: string, what: string) =>
      fs.readFileString(expandUser(file)).pipe(
        Effect.map((text) => text.trim()),
        Effect.mapError((problem) => refusal(`cannot read ${what}: ${problem.message}`)),
      );
    // The token comes from, in order: PRESSBED_TOKEN, an explicit file (a missing or empty file
    // fails closed, and never falls back to a new token), the data-dir file of an earlier run, the
    // old `~/.pressbed/token` default, or a new random token that is stored in the data dir.
    const legacyTokenFile = path.join(configDir, "token");
    const dataDirTokenFile = path.join(dataDir, "token");
    const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
    const tokenFile =
      inlineToken !== "" || explicitTokenFile !== ""
        ? explicitTokenFile
        : legacyTokenFile !== dataDirTokenFile &&
            !(yield* exists(dataDirTokenFile)) &&
            (yield* exists(legacyTokenFile))
          ? legacyTokenFile
          : "";
    let token = inlineToken;
    if (token === "" && tokenFile !== "") {
      token = yield* readText(tokenFile, "token file");
      if (token === "") {
        return yield* refusal("empty token file");
      }
    } else if (token === "") {
      const boot = yield* bootstrapToken(dataDir).pipe(
        Effect.mapError((problem) => refusal(problem.message)),
      );
      // The path only: the token never reaches a log.
      yield* Effect.sync(() => process.stderr.write(`Bootstrap token stored at ${boot.path}\n`));
      token = boot.token;
    }

    const inlineSecret = (yield* env("SESSION_SECRET")).trim();
    const sessionSecret =
      sessionSecretFile !== ""
        ? yield* readText(sessionSecretFile, "session secret file")
        : inlineSecret || undefined;
    if (sessionSecret === "") {
      return yield* refusal("empty session secret file");
    }
    if (sessionSecret !== undefined && constantTimeEqual(sessionSecret, token)) {
      const origin = sessionSecretFile !== "" ? "session secret file" : "PRESSBED_SESSION_SECRET";
      return yield* refusal(`${origin} must differ from the upload token`);
    }

    const policy = emailPolicy
      ? RBACPolicy.fromEmails({ admins: adminEmails, viewers: viewerEmails })
      : yield* RBACPolicy.load(rbacFileText === "" ? null : expandUser(rbacFileText)).pipe(
          Effect.mapError((problem) => refusal(problem.message)),
        );

    if (
      policy.personal !== undefined &&
      (allowAnonymousUploads ||
        oidcLinkEmails.trim() !== "" ||
        !modes.modes.includes("oidc") ||
        policy.personal.bindings.some((row) => row.issuer !== oidcIssuer))
    ) {
      return yield* refusal(
        "Personal workspaces require matching OIDC issuers, no email linking and no anonymous uploads.",
      );
    }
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
          ? yield* readText(oidcSecretFileText, "the OIDC client secret file")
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
      dataDir,
      expand: expandUser,
    });

    const autoBaseUrl = baseUrlRaw.trim().toLowerCase() === "auto";
    return {
      host,
      port,
      proxyHost,
      proxyPort,
      dataDir,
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
      blobDir: blobDirText === "" ? path.join(dataDir, "blobs") : expandUser(blobDirText),
      maxBlobBytes,
      storageQuotaBytes,
      trashRetentionDays,
      blobGcGraceSeconds,
      previewRenderer,
      siteTitle,
      accentPalette,
      publicShare,
      siteHost,
      sitePort,
      siteBaseUrl: siteBaseUrl === "" ? undefined : siteBaseUrl,
      siteSandboxMode,
      interactiveCdn,
    } satisfies ServerConfig;
  });
