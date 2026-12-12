/**
 * Wave 1a ergonomics: the zero-config token bootstrap, `PRESSBED_TOKEN`, the email RBAC lists,
 * `PRESSBED_PUBLIC_HOST` and the public-share sweep timer.
 */
import { NodeFileSystem, NodeServices } from "@effect/platform-node";
import { assert, describe, it, vi } from "@effect/vitest";
import { Effect, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { generateEd25519KeyPair } from "@pressbed/public-share/crypto";
import { loadConfig } from "../src/http/config.ts";
import type { ServerConfig } from "../src/http/config.ts";
import { makeWriteFence } from "../src/http/context.ts";
import { loadPublicShareSettings, parseSweepInterval } from "../src/http/public-share-config.ts";
import type { RevokeOutcome } from "../src/http/public-share-contract.ts";
import { sweepLoop, sweepTick } from "../src/http/public-share-sweep.ts";
import { RBACPolicy } from "../src/store/rbac.ts";
import { tempDir } from "./support/harness.ts";

/** Load the config in a throwaway HOME so `~/.pressbed` of the machine never leaks in. */
const load = (dir: string, environ: Record<string, string>, argv: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    vi.stubEnv("HOME", join(dir, "home"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    return yield* loadConfig(argv, {
      environ: { PRESSBED_DATA_DIR: join(dir, "data"), ...environ },
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.map((config) => ({
        config,
        stderr: stderr.mock.calls.map((call) => String(call[0])).join(""),
      })),
      Effect.ensuring(
        Effect.sync(() => {
          vi.unstubAllEnvs();
          stderr.mockRestore();
        }),
      ),
    );
  });

const failure = (
  effect: Effect.Effect<unknown, { readonly message: string; readonly exitCode: number }>,
) => Effect.flip(effect);

describe("token bootstrap", () => {
  it.effect("makes a 0600 token on first boot, reuses it, and never logs the raw token", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const first = yield* load(dir, {});
      const file = join(dir, "data", "token");
      assert.strictEqual(readFileSync(file, "utf8").trim(), first.config.token);
      assert.strictEqual(statSync(file).mode & 0o777, 0o600);
      assert.isAtLeast(first.config.token.length, 40);
      assert.include(first.stderr, `Bootstrap token stored at ${file}`);
      assert.notInclude(first.stderr, first.config.token);

      const second = yield* load(dir, {});
      assert.strictEqual(second.config.token, first.config.token);
      assert.notInclude(second.stderr, first.config.token);
    }),
  );

  it.effect("uses PRESSBED_TOKEN as given and writes no file", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const { config } = yield* load(dir, { PRESSBED_TOKEN: "  env-token-0123456789  " });
      assert.strictEqual(config.token, "env-token-0123456789");
      assert.throws(() => statSync(join(dir, "data", "token")));
    }),
  );

  it.effect("accepts the legacy TAILPLAN_TOKEN name", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const { config } = yield* load(dir, { TAILPLAN_TOKEN: "legacy-token-0123456789" });
      assert.strictEqual(config.token, "legacy-token-0123456789");
    }),
  );

  it.effect("treats a whitespace-only PRESSBED_TOKEN as unset and bootstraps", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const { config } = yield* load(dir, { PRESSBED_TOKEN: "   " });
      assert.strictEqual(readFileSync(join(dir, "data", "token"), "utf8").trim(), config.token);
    }),
  );

  it.effect("fails closed when PRESSBED_TOKEN and a token file are both set", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const file = join(dir, "given-token");
      writeFileSync(file, "file-token-0123456789\n", { mode: 0o600 });
      const viaEnv = yield* failure(
        load(dir, { PRESSBED_TOKEN: "env-token-0123456789", PRESSBED_TOKEN_FILE: file }),
      );
      assert.strictEqual(viaEnv.exitCode, 2);
      assert.include(viaEnv.message, "PRESSBED_TOKEN");
      const viaFlag = yield* failure(
        load(dir, { PRESSBED_TOKEN: "env-token-0123456789" }, ["--token-file", file]),
      );
      assert.strictEqual(viaFlag.exitCode, 2);
    }),
  );

  it.effect("fails closed on a missing or empty explicit token file and never generates", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const missing = yield* failure(load(dir, { PRESSBED_TOKEN_FILE: join(dir, "absent") }));
      assert.strictEqual(missing.exitCode, 1);
      assert.include(missing.message, "cannot read token file");
      const viaFlag = yield* failure(load(dir, {}, ["--token-file", join(dir, "absent")]));
      assert.strictEqual(viaFlag.exitCode, 1);
      const empty = join(dir, "empty");
      writeFileSync(empty, "\n", { mode: 0o600 });
      const blank = yield* failure(load(dir, { PRESSBED_TOKEN_FILE: empty }));
      assert.include(blank.message, "empty token file");
      assert.throws(() => statSync(join(dir, "data", "token")));
    }),
  );

  it.effect("never replaces an empty bootstrap token file", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(join(dir, "data", "token"), "", { mode: 0o600 });
      const error = yield* failure(load(dir, {}));
      assert.strictEqual(error.exitCode, 1);
      assert.strictEqual(readFileSync(join(dir, "data", "token"), "utf8"), "");
    }),
  );

  it.effect("keeps using the old ~/.pressbed/token when the data dir has no token yet", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      mkdirSync(join(dir, "home", ".pressbed"), { recursive: true });
      writeFileSync(join(dir, "home", ".pressbed", "token"), "old-home-token-0123456789\n", {
        mode: 0o600,
      });
      const { config } = yield* load(dir, {});
      assert.strictEqual(config.token, "old-home-token-0123456789");
      assert.throws(() => statSync(join(dir, "data", "token")));
    }),
  );
});

describe("email RBAC lists", () => {
  const roles = (config: ServerConfig, email: string, emailVerified = true) =>
    config.auth.policy.resolve({ email, emailVerified, groups: [] });

  it.effect("compile to a configured, deny-by-default policy that needs a verified email", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const { config } = yield* load(dir, {
        PRESSBED_TOKEN: "env-token-0123456789",
        PRESSBED_ADMIN_EMAILS: "Boss@Example.test, ",
        PRESSBED_VIEWER_EMAILS: "reader@example.test,boss@example.test",
      });
      assert.isTrue(config.auth.policy.configured);
      const admin = roles(config, "boss@example.test");
      assert.strictEqual(admin?.instanceRole, "admin");
      assert.strictEqual(admin?.workspaces["owner"], "admin");
      const viewer = roles(config, "reader@example.test");
      assert.strictEqual(viewer?.instanceRole, null);
      assert.deepStrictEqual(viewer?.workspaces, { owner: "viewer" });
      // Deny by default: an unlisted address, an unverified listed address and no email all fail.
      assert.isNull(roles(config, "stranger@example.test"));
      assert.isNull(roles(config, "boss@example.test", false));
      assert.isNull(config.auth.policy.resolve({ emailVerified: true, groups: [] }));
    }),
  );

  it("an empty list is still a configured policy that denies everyone", () => {
    const policy = RBACPolicy.fromEmails({ admins: [], viewers: [] });
    assert.isTrue(policy.configured);
    assert.isNull(policy.resolve({ email: "a@example.test", emailVerified: true, groups: [] }));
  });

  it.effect("fail closed together with an RBAC policy file or with a bad address", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const policy = join(dir, "rbac.json");
      writeFileSync(policy, JSON.stringify({ rules: [] }));
      const both = yield* failure(
        load(dir, {
          PRESSBED_TOKEN: "env-token-0123456789",
          PRESSBED_ADMIN_EMAILS: "boss@example.test",
          PRESSBED_RBAC_POLICY_FILE: policy,
        }),
      );
      assert.strictEqual(both.exitCode, 2);
      assert.include(both.message, "RBAC policy file");
      const viaFlag = yield* failure(
        load(
          dir,
          { PRESSBED_TOKEN: "env-token-0123456789", PRESSBED_VIEWER_EMAILS: "a@example.test" },
          ["--rbac-policy-file", policy],
        ),
      );
      assert.strictEqual(viaFlag.exitCode, 2);
      const bad = yield* failure(
        load(dir, {
          PRESSBED_TOKEN: "env-token-0123456789",
          PRESSBED_ADMIN_EMAILS: "not-an-email",
        }),
      );
      assert.include(bad.message, "PRESSBED_ADMIN_EMAILS");
    }),
  );
});

describe("public host and sweep interval", () => {
  const settingsEnv = (dir: string, extra: Record<string, string>) =>
    Effect.gen(function* () {
      const pair = yield* generateEd25519KeyPair("k1");
      const tokenFile = join(dir, "cf-token");
      const keyFile = join(dir, "key.pem");
      writeFileSync(tokenFile, "cf-token\n", { mode: 0o600 });
      writeFileSync(keyFile, pair.privateKeyPem, { mode: 0o600 });
      return {
        PUBLIC_CF_ACCOUNT_ID: "acct1",
        PUBLIC_CF_PROJECT: "pressbed-public",
        PUBLIC_CF_TOKEN_FILE: tokenFile,
        PUBLIC_SIGNING_KEY_FILE: keyFile,
        ...extra,
      } as Record<string, string>;
    });
  const settings = (dir: string, env: Record<string, string>) =>
    loadPublicShareSettings({
      env: (suffix) => Effect.succeed(env[suffix] ?? ""),
      fail: (message) => message,
      dataDir: dir,
      expand: (path) => path,
    }).pipe(Effect.provide(NodeFileSystem.layer));

  it.effect("PUBLIC_HOST sets both hosts, and the split names still override", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const one = yield* settings(
        dir,
        yield* settingsEnv(dir, { PUBLIC_HOST: "Share.Example.test" }),
      );
      assert.deepStrictEqual(one?.config.hosts, {
        s: "share.example.test",
        share: "share.example.test",
      });
      const split = yield* settings(
        dir,
        yield* settingsEnv(dir, {
          PUBLIC_HOST: "share.example.test",
          PUBLIC_HOST_S: "s.example.test",
        }),
      );
      assert.deepStrictEqual(split?.config.hosts, {
        s: "s.example.test",
        share: "share.example.test",
      });
      const legacy = yield* settings(
        dir,
        yield* settingsEnv(dir, {
          PUBLIC_HOST_S: "s.example.test",
          PUBLIC_HOST_SHARE: "share.example.test",
        }),
      );
      assert.deepStrictEqual(legacy?.config.hosts, {
        s: "s.example.test",
        share: "share.example.test",
      });
    }),
  );

  it.effect("stay off with nothing set and fail closed on a partial set", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      assert.isUndefined(yield* settings(dir, {}));
      const noHost = yield* Effect.flip(settings(dir, yield* settingsEnv(dir, {})));
      assert.include(noHost, "PRESSBED_PUBLIC_HOST");
      const halfHost = yield* Effect.flip(
        settings(dir, yield* settingsEnv(dir, { PUBLIC_HOST_S: "s.example.test" })),
      );
      assert.include(halfHost, "PRESSBED_PUBLIC_HOST");
      const lonely = yield* Effect.flip(settings(dir, { PUBLIC_SWEEP_INTERVAL: "15m" }));
      assert.include(lonely, "missing");
    }),
  );

  it("parses the sweep interval and rejects what it cannot read", () => {
    assert.strictEqual(parseSweepInterval("900"), 900_000);
    assert.strictEqual(parseSweepInterval("90s"), 90_000);
    assert.strictEqual(parseSweepInterval("15m"), 900_000);
    assert.strictEqual(parseSweepInterval(" 1H "), 3_600_000);
    assert.strictEqual(parseSweepInterval("6h"), 21_600_000);
    for (const bad of ["", "0", "30", "59s", "1d", "-5m", "1.5h", "m", "8d", "999999999h"]) {
      assert.isUndefined(parseSweepInterval(bad), bad);
    }
  });

  it.effect("loads the interval and fails closed on a bad one", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const base = yield* settingsEnv(dir, { PUBLIC_HOST: "share.example.test" });
      assert.isUndefined((yield* settings(dir, base))?.sweepIntervalMs);
      const on = yield* settings(dir, { ...base, PUBLIC_SWEEP_INTERVAL: "15m" });
      assert.strictEqual(on?.sweepIntervalMs, 900_000);
      const error = yield* Effect.flip(settings(dir, { ...base, PUBLIC_SWEEP_INTERVAL: "soon" }));
      assert.include(error, "PRESSBED_PUBLIC_SWEEP_INTERVAL");
    }),
  );
});

describe("sweep timer", () => {
  const started: RevokeOutcome = { _tag: "Started", jobId: "job-1" };

  const rig = (readOnly: boolean, sweepOutcome: () => Effect.Effect<RevokeOutcome>) =>
    Effect.gen(function* () {
      const fence = yield* makeWriteFence(readOnly);
      const calls = yield* Ref.make(0);
      const logs = yield* Ref.make<ReadonlyArray<Readonly<Record<string, unknown>>>>([]);
      const scheduler = {
        intervalMs: 60_000,
        fence,
        sweep: Ref.update(calls, (n) => n + 1).pipe(Effect.andThen(sweepOutcome())),
        log: (record: Readonly<Record<string, unknown>>) =>
          Ref.update(logs, (all) => [...all, record]),
      };
      return { fence, calls, logs, scheduler };
    });

  it.effect("skips a tick while the write fence is on, without calling the sweep", () =>
    Effect.gen(function* () {
      const { calls, logs, scheduler } = yield* rig(true, () => Effect.succeed(started));
      const tick = yield* sweepTick(scheduler);
      assert.deepStrictEqual(tick, { outcome: "skipped", reason: "read_only" });
      assert.strictEqual(yield* Ref.get(calls), 0);
      assert.strictEqual((yield* Ref.get(logs))[0]?.["event"], "public_share_sweep");
    }),
  );

  it.effect("runs on every interval, and resumes after the fence lifts", () =>
    Effect.gen(function* () {
      const { fence, calls, scheduler } = yield* rig(true, () => Effect.succeed(started));
      const fiber = yield* Effect.forkChild(sweepLoop(scheduler));
      yield* TestClock.adjust(60_000);
      assert.strictEqual(yield* Ref.get(calls), 0);
      yield* fence.set(false);
      yield* TestClock.adjust(60_000);
      yield* TestClock.adjust(60_000);
      assert.strictEqual(yield* Ref.get(calls), 2);
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("logs a refusal and survives a defect, and keeps ticking", () =>
    Effect.gen(function* () {
      const outcomes: Array<() => Effect.Effect<RevokeOutcome>> = [
        () => Effect.die("Pages is down"),
        () => Effect.succeed({ _tag: "Refused", status: 429, code: "budget", error: "no" }),
        () => Effect.succeed(started),
      ];
      const next = yield* Ref.make(0);
      const { calls, logs, scheduler } = yield* rig(false, () =>
        Ref.getAndUpdate(next, (n) => n + 1).pipe(
          Effect.flatMap((n) => (outcomes[n] ?? outcomes[2]!)()),
        ),
      );
      const fiber = yield* Effect.forkChild(sweepLoop(scheduler));
      for (let index = 0; index < 3; index += 1) {
        yield* TestClock.adjust(60_000);
      }
      assert.strictEqual(yield* Ref.get(calls), 3);
      assert.deepStrictEqual(
        (yield* Ref.get(logs)).map((record) => record["outcome"]),
        ["failed", "refused", "started"],
      );
      yield* Fiber.interrupt(fiber);
    }),
  );
});
