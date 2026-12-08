import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configPath,
  defaultConfigPath,
  loadConfig,
  resolvePagesTarget,
  resolveSigner,
} from "../src/config.ts";
import { generateEd25519KeyPair } from "../src/crypto.ts";

const baseConfig = (extra: Record<string, unknown> = {}) => ({
  hosts: { s: "s.example.test", share: "share.example.test" },
  publicKeys: [{ kid: "k1", publicKey: "A".repeat(43) }],
  ...extra,
});

const folder = (config: unknown): { dir: string; path: string } => {
  const dir = mkdtempSync(join(tmpdir(), "pb-config-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(config));
  return { dir, path };
};

const secret = (dir: string, name: string, text: string, mode = 0o600): void => {
  const path = join(dir, name);
  writeFileSync(path, `${text}\n`);
  chmodSync(path, mode);
};

describe("config", () => {
  it("finds the default path from XDG_CONFIG_HOME or HOME", () => {
    expect(defaultConfigPath({ XDG_CONFIG_HOME: "/x" })).toBe("/x/pressbed-public/config.json");
    expect(defaultConfigPath({ HOME: "/h" })).toBe("/h/.config/pressbed-public/config.json");
  });

  it.effect("loads the explicit path first, then the environment path", () =>
    Effect.gen(function* () {
      const one = folder(baseConfig());
      const two = folder(baseConfig({ scannerRulesPath: "rules.json" }));
      const explicit = yield* loadConfig(one.path, { PRESSBED_PUBLIC_CONFIG: two.path });
      expect(explicit.config.scannerRulesPath).toBeUndefined();
      const viaEnv = yield* loadConfig(undefined, { PRESSBED_PUBLIC_CONFIG: two.path });
      expect(viaEnv.config.scannerRulesPath).toBe("rules.json");
      expect(configPath(viaEnv, "rules.json")).toBe(join(two.dir, "rules.json"));
      expect(configPath(viaEnv, "/abs/rules.json")).toBe("/abs/rules.json");
    }),
  );

  it.effect("fails with a plain message for a missing or invalid config", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(
        loadConfig(join(tmpdir(), "pb-no-such", "config.json"), {}),
      );
      expect(missing.message).toContain("cannot be read");
      const bad = folder({ hosts: {} });
      expect((yield* Effect.flip(loadConfig(bad.path, {}))).message).toContain("not valid");
    }),
  );

  it.effect(
    "resolves each Cloudflare field in order: environment, config, then a private file",
    () =>
      Effect.gen(function* () {
        const { dir, path } = folder(
          baseConfig({ cloudflare: { accountId: "from_config", project: "cfg-proj" } }),
        );
        secret(dir, "cf-pages-api-token", "file-token");
        secret(dir, "cf-pages-account-id", "from_file");
        secret(dir, "cf-pages-project-name", "file-proj");
        const loaded = yield* loadConfig(path, {});

        const fromFiles = yield* resolvePagesTarget(loaded, {});
        expect(fromFiles).toMatchObject({
          token: "file-token",
          accountId: "from_config",
          project: "cfg-proj",
        });

        const fromEnv = yield* resolvePagesTarget(loaded, {
          CF_PAGES_API_TOKEN: "env-token",
          CF_PAGES_ACCOUNT_ID: "env_acct",
          CF_PAGES_PROJECT_NAME: "env-proj",
        });
        expect(fromEnv).toMatchObject({
          token: "env-token",
          accountId: "env_acct",
          project: "env-proj",
        });

        const legacy = yield* resolvePagesTarget(loaded, { CLOUDFLARE_API_TOKEN: "legacy-token" });
        expect(legacy.token).toBe("legacy-token");

        const bare = folder(baseConfig());
        secret(bare.dir, "cf-pages-api-token", "t");
        secret(bare.dir, "cf-pages-account-id", "acct_9");
        secret(bare.dir, "cf-pages-project-name", "proj-9");
        const bareTarget = yield* resolvePagesTarget(
          yield* loadConfig(bare.path, {}),
          {},
          "https://api.test/v4",
        );
        expect(bareTarget).toEqual({
          token: "t",
          accountId: "acct_9",
          project: "proj-9",
          apiBase: "https://api.test/v4",
        });
      }),
  );

  it.effect("rejects a secret file that group or others can read", () =>
    Effect.gen(function* () {
      const { dir, path } = folder(
        baseConfig({ cloudflare: { accountId: "acct", project: "proj" } }),
      );
      secret(dir, "cf-pages-api-token", "token", 0o640);
      const failure = yield* Effect.flip(resolvePagesTarget(yield* loadConfig(path, {}), {}));
      expect(failure.message).toContain("mode 0600");
      // The message names the file, never its content.
      expect(failure.message).not.toContain("token\n");
    }),
  );

  it.effect("names every missing field and treats an empty value as missing", () =>
    Effect.gen(function* () {
      const { path } = folder(baseConfig());
      const failure = yield* Effect.flip(
        resolvePagesTarget(yield* loadConfig(path, {}), { CF_PAGES_API_TOKEN: "  " }),
      );
      expect(failure.message).toContain("API token");
      expect(failure.message).toContain("account id");
      expect(failure.message).toContain("project name");
    }),
  );

  it.effect("rejects an account id or project name that is not well formed", () =>
    Effect.gen(function* () {
      const { path } = folder(baseConfig());
      const loaded = yield* loadConfig(path, {});
      const failure = yield* Effect.flip(
        resolvePagesTarget(loaded, {
          CF_PAGES_API_TOKEN: "t",
          CF_PAGES_ACCOUNT_ID: "a/b",
          CF_PAGES_PROJECT_NAME: "p",
        }),
      );
      expect(failure.message).toContain("not valid");
    }),
  );

  it.effect("loads the signing key only from a private file that matches the key ring", () =>
    Effect.gen(function* () {
      const keys = yield* generateEd25519KeyPair("k1");
      const { dir, path } = folder(baseConfig({ signing: { kid: "k1", keyFile: "keys/k1.pem" } }));
      mkdirSync(join(dir, "keys"));
      secret(join(dir, "keys"), "k1.pem", keys.privateKeyPem.trim(), 0o644);
      const loaded = yield* loadConfig(path, {});
      expect((yield* Effect.flip(resolveSigner(loaded, {}))).message).toContain("mode 0600");
      chmodSync(join(dir, "keys", "k1.pem"), 0o600);
      const signer = yield* resolveSigner(loaded, {});
      expect(signer.kid).toBe("k1");
      expect(signer.privateKeyPem.trim()).toBe(keys.privateKeyPem.trim());

      const unknown = folder(baseConfig({ signing: { kid: "k2", keyFile: "k.pem" } }));
      secret(unknown.dir, "k.pem", keys.privateKeyPem.trim());
      expect(
        (yield* Effect.flip(resolveSigner(yield* loadConfig(unknown.path, {}), {}))).message,
      ).toContain("key ring");

      const none = folder(baseConfig());
      expect(
        (yield* Effect.flip(resolveSigner(yield* loadConfig(none.path, {}), {}))).message,
      ).toContain("no signing key");
    }),
  );
});
