/**
 * `PRESSBED_PUBLIC_*`: the server settings for internet links. Node only.
 *
 * Six variables are required as a set: both hosts, the Cloudflare account and project, and the
 * token and signing-key files. With none of them set the feature is off. A partial set, a file
 * that cannot be read, a bad key or a bad scanner-rules file stops the server at start.
 */
import { Effect, FileSystem, Schema } from "effect";
import { derivePublicKeyFromPrivate } from "@pressbed/public-share/crypto";
import { DEFAULT_RULES, parseExtraRules } from "@pressbed/public-share/scanner";
import type { ScanRule } from "@pressbed/public-share/scanner";
import { PublicConfig, PublicKeyEntry } from "@pressbed/public-share/schema";
import type { Signer } from "@pressbed/public-share/crypto";

export interface PublicShareSettings {
  readonly config: PublicConfig;
  readonly accountId: string;
  readonly project: string;
  /** The Cloudflare API token. It stays in memory and is never logged. */
  readonly token: string;
  readonly signer: Signer;
  /** The default rules plus the configured extra rules. */
  readonly rules: ReadonlyArray<ScanRule>;
  readonly stateDir: string;
  readonly apiBase?: string | undefined;
}

export const REQUIRED_SUFFIXES = [
  "PUBLIC_HOST_S",
  "PUBLIC_HOST_SHARE",
  "PUBLIC_CF_ACCOUNT_ID",
  "PUBLIC_CF_PROJECT",
  "PUBLIC_CF_TOKEN_FILE",
  "PUBLIC_SIGNING_KEY_FILE",
] as const;

export const OPTIONAL_SUFFIXES = [
  "PUBLIC_SIGNING_KID",
  "PUBLIC_PUBLIC_KEYS_FILE",
  "PUBLIC_SCANNER_RULES_FILE",
  "PUBLIC_STATE_DIR",
  "PUBLIC_API_BASE",
  "PUBLIC_SANDBOX_ORIGIN",
  "PUBLIC_ALIAS_HOSTS",
] as const;

const KEY_RING = Schema.fromJsonString(Schema.Array(PublicKeyEntry));
const ACCOUNT_RE = /^[A-Za-z0-9_-]+$/u;
const PROJECT_RE = /^[a-z0-9][a-z0-9-]*$/u;

/**
 * Read the settings. `env` reads one `PRESSBED_*` suffix (with its alias); `fail` builds the
 * start-up error. Returns `undefined` when no variable is set.
 */
export const loadPublicShareSettings = <E>(options: {
  readonly env: (suffix: string) => Effect.Effect<string, E>;
  readonly fail: (message: string) => E;
  readonly dataDir: string;
  readonly expand: (path: string) => string;
}): Effect.Effect<PublicShareSettings | undefined, E, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { env, fail, expand } = options;
    const values: Record<string, string> = {};
    for (const suffix of [...REQUIRED_SUFFIXES, ...OPTIONAL_SUFFIXES]) {
      values[suffix] = (yield* env(suffix)).trim();
    }
    const set = (suffix: string) => (values[suffix] ?? "") !== "";
    if (![...REQUIRED_SUFFIXES, ...OPTIONAL_SUFFIXES].some(set)) {
      return undefined;
    }
    const missing = REQUIRED_SUFFIXES.filter((suffix) => !set(suffix));
    if (missing.length > 0) {
      return yield* Effect.fail(
        fail(
          `internet sharing needs every one of PRESSBED_${REQUIRED_SUFFIXES.join(", PRESSBED_")}; missing PRESSBED_${missing.join(", PRESSBED_")}`,
        ),
      );
    }
    const value = (suffix: string): string => values[suffix] ?? "";

    /** A secret file: a regular file with no group or other permission bit. */
    const readSecret = (suffix: string, what: string) =>
      Effect.gen(function* () {
        const path = expand(value(suffix));
        const info = yield* fs
          .stat(path)
          .pipe(Effect.mapError(() => fail(`cannot read the ${what} file (PRESSBED_${suffix})`)));
        if (info.type !== "File") {
          return yield* Effect.fail(fail(`the ${what} file is not a regular file`));
        }
        if ((Number(info.mode) & 0o077) !== 0) {
          return yield* Effect.fail(
            fail(`the ${what} file must not be readable by group or others (chmod 600)`),
          );
        }
        const text = (yield* fs
          .readFileString(path)
          .pipe(
            Effect.mapError(() => fail(`cannot read the ${what} file (PRESSBED_${suffix})`)),
          )).trim();
        if (text === "") {
          return yield* Effect.fail(fail(`the ${what} file is empty`));
        }
        return text;
      });

    const accountId = value("PUBLIC_CF_ACCOUNT_ID");
    const project = value("PUBLIC_CF_PROJECT");
    if (!ACCOUNT_RE.test(accountId) || !PROJECT_RE.test(project)) {
      return yield* Effect.fail(fail("the Cloudflare account id or project name is not valid"));
    }
    const token = yield* readSecret("PUBLIC_CF_TOKEN_FILE", "Cloudflare token");
    const keyText = yield* readSecret("PUBLIC_SIGNING_KEY_FILE", "signing key");
    const derived = yield* derivePublicKeyFromPrivate(keyText).pipe(
      Effect.mapError(() => fail("the signing key is not an Ed25519 PKCS#8 key")),
    );
    const kid = set("PUBLIC_SIGNING_KID") ? value("PUBLIC_SIGNING_KID") : derived.kid;

    let ring: ReadonlyArray<PublicKeyEntry> = [];
    if (set("PUBLIC_PUBLIC_KEYS_FILE")) {
      const text = yield* fs
        .readFileString(expand(value("PUBLIC_PUBLIC_KEYS_FILE")))
        .pipe(Effect.mapError(() => fail("cannot read the public keys file")));
      ring = yield* Schema.decodeUnknownEffect(KEY_RING)(text).pipe(
        Effect.mapError(() => fail("the public keys file is not a JSON array of {kid, publicKey}")),
      );
    }
    const active = { kid, publicKey: derived.publicKey };
    const conflict = ring.find(
      (entry) => entry.kid === kid && entry.publicKey !== derived.publicKey,
    );
    if (conflict !== undefined) {
      return yield* Effect.fail(fail(`the public keys file has another key for the id ${kid}`));
    }
    const seen = new Set<string>([kid]);
    const publicKeys = [active];
    for (const entry of ring) {
      if (!seen.has(entry.kid)) {
        seen.add(entry.kid);
        publicKeys.push(entry);
      }
    }

    const sandboxOrigin = set("PUBLIC_SANDBOX_ORIGIN")
      ? value("PUBLIC_SANDBOX_ORIGIN").replace(/\/+$/u, "").toLowerCase()
      : undefined;
    const aliasHosts = set("PUBLIC_ALIAS_HOSTS")
      ? value("PUBLIC_ALIAS_HOSTS")
          .split(",")
          .map((item) => item.trim().toLowerCase())
          .filter((item) => item !== "")
      : undefined;

    const config = yield* Schema.decodeUnknownEffect(PublicConfig)({
      hosts: {
        s: value("PUBLIC_HOST_S").toLowerCase(),
        share: value("PUBLIC_HOST_SHARE").toLowerCase(),
      },
      ...(aliasHosts !== undefined && aliasHosts.length > 0 ? { aliasHosts } : {}),
      ...(sandboxOrigin === undefined ? {} : { sandboxOrigin }),
      publicKeys,
    }).pipe(
      Effect.mapError(() =>
        fail("the public hosts, sandbox origin or signing key id are not valid"),
      ),
    );

    let extra: ReadonlyArray<ScanRule> = [];
    if (set("PUBLIC_SCANNER_RULES_FILE")) {
      const text = yield* fs
        .readFileString(expand(value("PUBLIC_SCANNER_RULES_FILE")))
        .pipe(Effect.mapError(() => fail("cannot read the scanner rules file")));
      extra = yield* parseExtraRules(text).pipe(
        Effect.catchTag("ScanBlockedError", (error) => Effect.fail(fail(error.message))),
      );
    }

    let apiBase: string | undefined;
    if (set("PUBLIC_API_BASE")) {
      const raw = value("PUBLIC_API_BASE").replace(/\/+$/u, "");
      const parsed = URL.canParse(raw) ? new URL(raw) : undefined;
      if (parsed === undefined || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
        return yield* Effect.fail(fail("PRESSBED_PUBLIC_API_BASE must be an http or https URL"));
      }
      apiBase = raw;
    }

    return {
      config,
      accountId,
      project,
      token,
      signer: { kid, privateKeyPem: `${keyText}\n` },
      rules: [...DEFAULT_RULES, ...extra],
      stateDir: set("PUBLIC_STATE_DIR")
        ? expand(value("PUBLIC_STATE_DIR"))
        : `${options.dataDir.replace(/\/+$/u, "")}/public-share`,
      ...(apiBase === undefined ? {} : { apiBase }),
    } satisfies PublicShareSettings;
  });
