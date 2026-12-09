/**
 * Pressbed brand constants and pure compatibility helpers: a TypeScript port of `pressbed_brand.py`.
 *
 * Pressbed is the new name of Tailplan. Every public name has a canonical Pressbed form and a
 * legacy Tailplan form. Readers accept both. Writers emit the canonical form, and emit the legacy
 * form too where old clients need it.
 */
import { Effect, FileSystem, Option, Path, Schema } from "effect";

// --- Names -------------------------------------------------------------------------------------

export const BRAND_NAME = "Pressbed";
export const CLI_NAME = "pressbed";
export const LEGACY_BRAND_NAME = "Tailplan";
export const LEGACY_CLI_NAME = "tailplan";

export const ENV_PREFIX = "PRESSBED_";
export const LEGACY_ENV_PREFIX = "TAILPLAN_";

export const API_KEY_PREFIX = "pb_";
export const LEGACY_API_KEY_PREFIX = "tp_";
export const CONNECT_CODE_PREFIX = "pbc_";
export const LEGACY_CONNECT_CODE_PREFIX = "tpc_";

// --- Page meta names ---------------------------------------------------------------------------

export const UI_META_NAME = "pressbed-ui";
export const LEGACY_UI_META_NAME = "tailplan-ui";
export const THEME_META_NAME = "pressbed-theme";
export const LEGACY_THEME_META_NAME = "tailplan-theme";
export const CHROME_META_NAME = "pressbed-chrome";
export const LEGACY_CHROME_META_NAME = "tailplan-chrome";

export const UI_META_NAMES = [UI_META_NAME, LEGACY_UI_META_NAME] as const;
export const THEME_META_NAMES = [THEME_META_NAME, LEGACY_THEME_META_NAME] as const;
export const CHROME_META_NAMES = [CHROME_META_NAME, LEGACY_CHROME_META_NAME] as const;

// --- Files, cookies, clients -------------------------------------------------------------------

export const DB_FILENAME = "pressbed.db";
export const LEGACY_DB_FILENAME = "tailplan.db";

export const SESSION_COOKIE = "pressbed_session";
export const LEGACY_SESSION_COOKIE = "tailplan_session";
export const VIEW_COOKIE = "pressbed_view";
export const LEGACY_VIEW_COOKIE = "tailplan_view";
export const OIDC_COOKIE = "pressbed_oidc";
export const LEGACY_OIDC_COOKIE = "tailplan_oidc";

export const USER_AGENT_PREFIXES = ["pressbed/", "tailplan/", "tailplan-share/"] as const;

export const CONFIG_DIR_NAME = ".pressbed";
export const LEGACY_CONFIG_DIR_NAME = ".tailplan";

// --- Permanent internal KDF constants ----------------------------------------------------------
// These two values MUST NEVER change, even though they still say "tailplan". They feed the HMAC
// key derivation behind session cookies, view tokens and OIDC state. A change would make every
// active session, view token and in-flight OIDC login invalid at once. They are not user-visible.

export const SESSION_SECRET_LABEL: Uint8Array = new TextEncoder().encode("tailplan-session-v1");
export const KDF_PURPOSE_TEMPLATE = "tailplan-{purpose}-v1";

/** The permanent KDF label for one purpose: `tailplan-<purpose>-v1`. */
export const kdfPurposeLabel = (purpose: string): string =>
  KDF_PURPOSE_TEMPLATE.replace("{purpose}", purpose);

// --- Response headers (RFC 6648: no `X-` prefix) -----------------------------------------------

export const HEADER_DRAFT_ID = "Pressbed-Draft-Id";
export const HEADER_DRAFT_VERSION = "Pressbed-Draft-Version";
export const HEADER_CONTENT_SHA256 = "Pressbed-Content-SHA256";
export const HEADER_CHROME = "Pressbed-Chrome";

export const LEGACY_HEADER_DRAFT_ID = "X-Tailplan-Draft-Id";
export const LEGACY_HEADER_DRAFT_VERSION = "X-Tailplan-Draft-Version";
export const LEGACY_HEADER_CONTENT_SHA256 = "X-Tailplan-Content-SHA256";
export const LEGACY_HEADER_CHROME = "X-Tailplan-Chrome";

export const POSTPLAN_HEADER_DRAFT_ID = "X-Postplan-Draft-Id";
export const POSTPLAN_HEADER_DRAFT_VERSION = "X-Postplan-Draft-Version";

// --- Environment -------------------------------------------------------------------------------

/** Both `PRESSBED_<suffix>` and `TAILPLAN_<suffix>` are set, to different values. */
export class EnvConflictError extends Schema.TaggedError<EnvConflictError>()("EnvConflictError", {
  newKey: Schema.String,
  legacyKey: Schema.String,
  message: Schema.String,
}) {}

export type Environ = Readonly<Record<string, string | undefined>>;

const warnedEnvSuffixes = new Set<string>();

/** Forget which legacy env names already warned. For tests. */
export const resetEnvWarnings = (): void => {
  warnedEnvSuffixes.clear();
};

const defaultWarn = (message: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${message}\n`);
  });

export interface ResolveEnvOptions {
  readonly environ?: Environ;
  readonly default?: string;
  readonly warn?: (message: string) => Effect.Effect<void>;
  readonly warnedKeys?: Set<string>;
}

/**
 * Read `PRESSBED_<suffix>`, falling back to `TAILPLAN_<suffix>`.
 *
 * A missing, empty or whitespace-only variable counts as unset. Values are trimmed. If both are set to different values, fail with an
 * `EnvConflictError` that names both. If only the legacy name is set, warn once per suffix and
 * return its value. If neither is set, return `default`.
 */
export const resolveEnv = (
  suffix: string,
  options: ResolveEnvOptions = {},
): Effect.Effect<string, EnvConflictError> =>
  Effect.gen(function* () {
    const env = options.environ ?? process.env;
    const newKey = ENV_PREFIX + suffix;
    const legacyKey = LEGACY_ENV_PREFIX + suffix;
    const newValue = (env[newKey] ?? "").trim();
    const legacyValue = (env[legacyKey] ?? "").trim();
    if (newValue !== "" && legacyValue !== "") {
      if (newValue !== legacyValue) {
        return yield* new EnvConflictError({
          newKey,
          legacyKey,
          message:
            `${newKey} and ${legacyKey} are both set to different values; ` +
            `unset ${legacyKey} or make them match`,
        });
      }
      return newValue;
    }
    if (newValue !== "") {
      return newValue;
    }
    if (legacyValue !== "") {
      const seen = options.warnedKeys ?? warnedEnvSuffixes;
      if (!seen.has(suffix)) {
        seen.add(suffix);
        yield* (options.warn ?? defaultWarn)(`${legacyKey} is deprecated; use ${newKey} instead`);
      }
      return legacyValue;
    }
    return options.default ?? "";
  });

// --- Paths -------------------------------------------------------------------------------------

/**
 * Return the database path in `dataDir`.
 *
 * A legacy `tailplan.db` is opened in place. Never copy or rename it: it can be a live SQLite WAL
 * database.
 */
export const resolveDbPath = (dataDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const primary = path.join(dataDir, DB_FILENAME);
    if (yield* fs.exists(primary)) {
      return primary;
    }
    const legacy = path.join(dataDir, LEGACY_DB_FILENAME);
    if (yield* fs.exists(legacy)) {
      return legacy;
    }
    return primary;
  });

/** Return the client config directory under `home`, the legacy name if only it exists. */
export const resolveConfigDir = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const primary = path.join(home, CONFIG_DIR_NAME);
    if (yield* fs.exists(primary)) {
      return primary;
    }
    const legacy = path.join(home, LEGACY_CONFIG_DIR_NAME);
    if (yield* fs.exists(legacy)) {
      return legacy;
    }
    return primary;
  });

// --- Cookies, headers, clients -----------------------------------------------------------------

/** Return the non-empty `primary` cookie, else the non-empty `legacy` one, else none. */
export const resolveCookie = (
  cookies: Readonly<Record<string, string | undefined>>,
  primary: string,
  legacy: string,
): Option.Option<string> => {
  const first = cookies[primary];
  if (first !== undefined && first !== "") {
    return Option.some(first);
  }
  const second = cookies[legacy];
  return second !== undefined && second !== "" ? Option.some(second) : Option.none();
};

export interface DraftHeaderOptions {
  readonly contentSha256?: string;
  readonly chrome?: string;
}

/** Return draft headers: canonical `Pressbed-*`, legacy `X-Tailplan-*`, then `X-Postplan-*`. */
export const draftResponseHeaders = (
  draftId: string,
  version: number | string,
  options: DraftHeaderOptions = {},
): ReadonlyArray<readonly [string, string]> => {
  const versionText = String(version);
  const headers: Array<readonly [string, string]> = [
    [HEADER_DRAFT_ID, draftId],
    [HEADER_DRAFT_VERSION, versionText],
  ];
  if (options.contentSha256 !== undefined) {
    headers.push([HEADER_CONTENT_SHA256, options.contentSha256]);
  }
  if (options.chrome !== undefined) {
    headers.push([HEADER_CHROME, options.chrome]);
  }
  headers.push([LEGACY_HEADER_DRAFT_ID, draftId], [LEGACY_HEADER_DRAFT_VERSION, versionText]);
  if (options.contentSha256 !== undefined) {
    headers.push([LEGACY_HEADER_CONTENT_SHA256, options.contentSha256]);
  }
  if (options.chrome !== undefined) {
    headers.push([LEGACY_HEADER_CHROME, options.chrome]);
  }
  headers.push([POSTPLAN_HEADER_DRAFT_ID, draftId], [POSTPLAN_HEADER_DRAFT_VERSION, versionText]);
  return headers;
};

/** True when `userAgent` comes from the Pressbed or legacy share CLI. */
export const isCliUserAgent = (userAgent: string | null | undefined): boolean =>
  USER_AGENT_PREFIXES.some((prefix) => (userAgent ?? "").startsWith(prefix));
