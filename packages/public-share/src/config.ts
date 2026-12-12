/**
 * Load the operator config and resolve credentials.
 *
 * The config file is `~/.config/pressbed-public/config.json` (or `--config`). It holds hosts, the
 * public key ring and file paths. It never holds a secret.
 *
 * Cloudflare Pages credentials resolve per field, first match wins:
 *   1. environment: `CF_PAGES_API_TOKEN` (or `CLOUDFLARE_API_TOKEN`), `CF_PAGES_ACCOUNT_ID`,
 *      `CF_PAGES_PROJECT_NAME`
 *   2. the `cloudflare` block of the config (account id and project only, never a token)
 *   3. sibling files in the config folder, each mode 0600 or tighter: `cf-pages-account-id`,
 *      `cf-pages-project-name`, `cf-pages-api-token`
 *
 * So an unattended `systemd --user` sweep runs with no secret in `config.json` or in a unit file.
 */
import { Effect, Predicate, Schema } from "effect";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Signer } from "./crypto.ts";
import { tryIfPresent } from "./ledger.ts";
import type { PagesTarget } from "./pages-client.ts";
import { ConfigError, PublicConfigJson } from "./schema.ts";
import type { PublicConfig } from "./schema.ts";

type Env = Readonly<Record<string, string | undefined>>;

const fail = (message: string) => new ConfigError({ message });

export const defaultConfigPath = (env: Env = process.env): string =>
  join(
    env["XDG_CONFIG_HOME"] || join(env["HOME"] ?? homedir(), ".config"),
    "pressbed-public",
    "config.json",
  );

const expandHome = (path: string, env: Env): string =>
  path === "~" || path.startsWith("~/") ? join(env["HOME"] ?? homedir(), path.slice(1)) : path;

export interface LoadedConfig {
  readonly config: PublicConfig;
  /** The folder that holds the config file. Relative paths and sibling secret files resolve here. */
  readonly dir: string;
  readonly path: string;
}

export const loadConfig = (
  explicitPath: string | undefined,
  env: Env = process.env,
): Effect.Effect<LoadedConfig, ConfigError> => {
  const path = resolve(
    expandHome(explicitPath ?? env["PRESSBED_PUBLIC_CONFIG"] ?? defaultConfigPath(env), env),
  );
  return Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: () => fail(`The config file ${path} cannot be read. Run keygen, then write the config.`),
  }).pipe(
    Effect.flatMap((text) =>
      Schema.decodeUnknownEffect(PublicConfigJson)(text).pipe(
        Effect.mapError(() => fail("The config file is not valid.")),
      ),
    ),
    Effect.map((config) => ({ config, dir: dirname(path), path })),
  );
};

/** A path from the config: `~` expands and a relative path is relative to the config folder. */
export const configPath = (loaded: LoadedConfig, value: string, env: Env = process.env): string => {
  const expanded = expandHome(value, env);
  return isAbsolute(expanded) ? expanded : join(loaded.dir, expanded);
};

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value.trim();

/** Read a file that holds a secret. It must be private: no group or other permission bit. */
const readPrivateFile = (
  path: string,
  what: string,
): Effect.Effect<string | undefined, ConfigError> =>
  Effect.gen(function* () {
    const unreadable = () => fail(`The ${what} file cannot be read.`);
    const info = yield* tryIfPresent(() => stat(path), unreadable);
    if (info === undefined) return undefined;
    if (!info.isFile()) return yield* unreadable();
    if ((info.mode & 0o077) !== 0) {
      return yield* fail(`The ${what} file must have mode 0600. Run: chmod 600 ${path}`);
    }
    return nonEmpty(
      yield* Effect.tryPromise({ try: () => readFile(path, "utf8"), catch: unreadable }),
    );
  });

/** The Pages target: account, project and API token, from the sources named at the top. */
export const resolvePagesTarget = (
  loaded: LoadedConfig,
  env: Env = process.env,
  apiBase?: string,
): Effect.Effect<PagesTarget, ConfigError> =>
  Effect.gen(function* () {
    // The first set environment variable, else the config value, else the sibling file. The file
    // is named for the first variable: `CF_PAGES_API_TOKEN` reads `cf-pages-api-token`.
    const field = (configured: string | undefined, ...names: [string, ...string[]]) =>
      Effect.gen(function* () {
        const file = names[0].toLowerCase().replaceAll("_", "-");
        const fromEnv = names.map((name) => nonEmpty(env[name])).find(Predicate.isNotUndefined);
        return fromEnv ?? configured ?? (yield* readPrivateFile(join(loaded.dir, file), file));
      });
    const cloudflare = loaded.config.cloudflare;
    const token = yield* field(undefined, "CF_PAGES_API_TOKEN", "CLOUDFLARE_API_TOKEN");
    const accountId = yield* field(cloudflare?.accountId, "CF_PAGES_ACCOUNT_ID");
    const project = yield* field(cloudflare?.project, "CF_PAGES_PROJECT_NAME");
    if (token === undefined || accountId === undefined || project === undefined) {
      const missing = Object.entries({
        "API token": token,
        "account id": accountId,
        "project name": project,
      }).filter(([, value]) => value === undefined);
      return yield* fail(
        `The Cloudflare Pages ${missing.map(([label]) => label).join(", ")} not set. See the README for the three sources.`,
      );
    }
    if (!/^[A-Za-z0-9_-]+$/u.test(accountId) || !/^[a-z0-9][a-z0-9-]*$/u.test(project)) {
      return yield* fail("The Cloudflare account id or project name is not valid.");
    }
    return { accountId, project, token, ...(apiBase === undefined ? {} : { apiBase }) };
  });

/** The Ed25519 signing key named in the config. Its file must be mode 0600. */
export const resolveSigner = (
  loaded: LoadedConfig,
  env: Env = process.env,
): Effect.Effect<Signer, ConfigError> =>
  Effect.gen(function* () {
    const signing = loaded.config.signing;
    if (signing === undefined)
      return yield* fail("The config has no signing key. Run keygen first.");
    const path = configPath(loaded, signing.keyFile, env);
    const pem = yield* readPrivateFile(path, "signing key");
    if (pem === undefined) return yield* fail("The signing key file is missing or empty.");
    if (!loaded.config.publicKeys.some((entry) => entry.kid === signing.kid)) {
      return yield* fail("The signing key id is not in the public key ring.");
    }
    return { kid: signing.kid, privateKeyPem: `${pem}\n` };
  });
