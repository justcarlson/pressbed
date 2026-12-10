/**
 * `docker-entrypoint.sh` in POSIX sh: image defaults, secret staging and the privilege drop.
 *
 * The script fixes five values on plain lines (runtime folder, user, group, staging owner and the
 * default token file), and no environment variable can change them. Each run copies the script into
 * a temp dir and swaps those five values for ones that work without root. Fakes go first on PATH:
 *
 * - `setpriv` records its arguments and the environment it would give to the command.
 * - `id` answers `-u` with root (the default) or with a runtime user id, so both modes run in a
 *   test that is not root.
 * - `pressbed-server` records its arguments and environment. The non-root mode needs it, because
 *   there the script starts the command itself.
 *
 * Every test runs the script and reads what it did. None reads the script text.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tempDir } from "./support/harness.ts";

const SCRIPT = join(import.meta.dirname, "..", "..", "..", "docker-entrypoint.sh");
const COMMAND = ["pressbed-server", "--flag", "two words"];

const FAKE_SETPRIV = `#!/bin/sh
printf '%s\\n' "$@" > "$HARNESS_DIR/setpriv-args"
env > "$HARNESS_DIR/setpriv-env"
`;
const FAKE_COMMAND = `#!/bin/sh
printf '%s\\n' "$@" > "$HARNESS_DIR/command-args"
env > "$HARNESS_DIR/command-env"
`;
const FAKE_ID = `#!/bin/sh
if [ "$1" = "-u" ]; then
    echo "\${HARNESS_FAKE_UID:-0}"
else
    exec /usr/bin/id "$@"
fi
`;

const PRODUCTION_CONSTANTS = {
  RUNTIME_DIRECTORY: "/run/tailplan",
  RUNTIME_UID: "10001",
  RUNTIME_GID: "10001",
  STAGING_OWNER: "0:0",
  DEFAULT_TOKEN_FILE: "/run/secrets/tailplan_upload_token",
} as const;

type FixedConstantName = keyof typeof PRODUCTION_CONSTANTS;

const FIXED_VALUES = Object.keys(PRODUCTION_CONSTANTS) as ReadonlyArray<FixedConstantName>;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Run {
  readonly status: number | null;
  readonly stderr: string;
  readonly directory: string;
  readonly runtime: string;
  readonly uid: number;
  readonly gid: number;
  /** True when the script dropped privileges through `setpriv`. */
  readonly called: boolean;
  /** True when the script started the command itself, as a non-root user. */
  readonly ran: boolean;
  readonly started: boolean;
  readonly setprivArgs: ReadonlyArray<string>;
  readonly commandArgs: ReadonlyArray<string>;
  readonly environment: Readonly<Record<string, string>>;
}

interface Options {
  readonly asRoot?: boolean;
  readonly defaultToken?: string;
  /** Gets the runtime folder path first, to plant files as an earlier start would. */
  readonly before?: (runtime: string) => void;
}

const lines = (path: string): ReadonlyArray<string> =>
  readFileSync(path, "utf8").split("\n").slice(0, -1);

const secret = (dir: string, name: string, content = "s3cret-value\n", mode = 0o400): string => {
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
};

const subdir = (dir: string, name: string): string => {
  const path = join(dir, name);
  mkdirSync(path);
  return path;
};

/** Copy the script with the five fixed values swapped for ones that work without root. */
const sandboxScript = (dir: string, defaultToken: string | undefined): string => {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const replacements: Record<FixedConstantName, string> = {
    RUNTIME_DIRECTORY: join(dir, "run-tailplan"),
    RUNTIME_UID: String(uid),
    RUNTIME_GID: String(gid),
    STAGING_OWNER: `${uid}:${gid}`,
    DEFAULT_TOKEN_FILE: defaultToken ?? join(dir, "no-default-token"),
  };
  const text = FIXED_VALUES.reduce(
    (current, name) => {
      const expected = PRODUCTION_CONSTANTS[name];
      const pattern = new RegExp(`^${name}=${escapeRegExp(expected)}$`, "m");
      assert.isTrue(
        pattern.test(current),
        `the script no longer fixes ${name}=${expected} on one line`,
      );
      return current.replace(pattern, () => `${name}=${replacements[name]}`);
    },
    readFileSync(SCRIPT, "utf8"),
  );
  const script = join(dir, "entrypoint.sh");
  writeFileSync(script, text, { mode: 0o755 });
  const fakeBin = subdir(dir, "bin");
  for (const [name, body] of [
    ["setpriv", FAKE_SETPRIV],
    ["id", FAKE_ID],
    ["pressbed-server", FAKE_COMMAND],
  ] as const) {
    writeFileSync(join(fakeBin, name), body, { mode: 0o755 });
  }
  return script;
};

/** Run the copied script with exactly `environ` and a minimal PATH. */
const run = (
  dir: string,
  environ: Readonly<Record<string, string>>,
  command: ReadonlyArray<string> = [],
  options: Options = {},
): Run => {
  const asRoot = options.asRoot ?? true;
  const script = sandboxScript(dir, options.defaultToken);
  const runtime = join(dir, "run-tailplan");
  options.before?.(runtime);
  const result = spawnSync("/bin/sh", [script, ...command], {
    encoding: "utf8",
    env: {
      PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
      HARNESS_DIR: dir,
      HARNESS_FAKE_UID: asRoot ? "0" : "10001",
      ...environ,
    },
  });
  const called = existsSync(join(dir, "setpriv-args"));
  const ran = existsSync(join(dir, "command-args"));
  const envFile = join(dir, called ? "setpriv-env" : "command-env");
  const environment: Record<string, string> = {};
  for (const line of called || ran ? lines(envFile) : []) {
    const at = line.indexOf("=");
    if (at > 0) environment[line.slice(0, at)] = line.slice(at + 1);
  }
  return {
    status: result.status,
    stderr: result.stderr,
    directory: dir,
    runtime,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    called,
    ran,
    started: called || ran,
    setprivArgs: called ? lines(join(dir, "setpriv-args")) : [],
    commandArgs: ran ? lines(join(dir, "command-args")) : [],
    environment,
  };
};

/** Names in the runtime folder. A root start may create the folder and leave it empty. */
const stagedFiles = (result: Run): ReadonlyArray<string> =>
  existsSync(result.runtime) ? readdirSync(result.runtime).sort() : [];

const assertStaged = (path: string, uid: number, gid: number): void => {
  const info = lstatSync(path);
  assert.isTrue(info.isFile(), `${path} is a regular file`);
  assert.strictEqual(info.mode & 0o777, 0o400);
  assert.deepStrictEqual([info.uid, info.gid], [uid, gid]);
};

const inTempDir = <A>(body: (dir: string) => A): Effect.Effect<A> =>
  Effect.scoped(Effect.map(tempDir, body));

const withToken = <A>(body: (dir: string, token: string) => A): Effect.Effect<A> =>
  inTempDir((dir) => body(dir, secret(dir, "upload-token-source", "tok-1234567890\n")));

const base = (token: string, extra: Readonly<Record<string, string>> = {}) => ({
  PRESSBED_TOKEN_FILE: token,
  ...extra,
});

/** The script resolves these itself, so a blank value under either name means "not set" here. */
const BLANK = ["", " ", "\t ", "  \n"] as const;
const RESOLVED_BY_SCRIPT = [
  "HOST",
  "PORT",
  "DATA_DIR",
  "BASE_URL",
  "SESSION_SECRET_FILE",
  "OIDC_CLIENT_SECRET_FILE",
  "PUBLIC_CF_TOKEN_FILE",
  "PUBLIC_SIGNING_KEY_FILE",
] as const;

describe("docker-entrypoint.sh", () => {
  it.effect("is valid POSIX sh syntax and executable", () =>
    Effect.sync(() => {
      assert.strictEqual(spawnSync("sh", ["-n", SCRIPT]).status, 0);
      assert.notStrictEqual(statSync(SCRIPT).mode & 0o111, 0);
    }),
  );

  it.effect("requires a command", () =>
    withToken((dir, token) => {
      const result = run(dir, base(token));
      assert.strictEqual(result.status, 1);
      assert.include(result.stderr, "container command is required");
      assert.isFalse(result.started);
    }),
  );

  for (const asRoot of [true, false]) {
    it.effect(`counts blank settings that the script resolves as unset (root: ${asRoot})`, () =>
      withToken((dir, token) => {
        const environ: Record<string, string> = { ...base(token) };
        RESOLVED_BY_SCRIPT.forEach((suffix, index) => {
          for (const prefix of ["PRESSBED_", "TAILPLAN_"]) {
            environ[prefix + suffix] = BLANK[index % 4] ?? "";
          }
        });
        environ["TAILPLAN_HOST"] = "127.0.0.1";
        const result = run(dir, environ, COMMAND, { asRoot });
        assert.strictEqual(result.status, 0, result.stderr);
        const seen = result.environment;
        assert.strictEqual(seen["PRESSBED_HOST"], "127.0.0.1");
        assert.notProperty(seen, "TAILPLAN_HOST");
        assert.strictEqual(seen["PRESSBED_PORT"], "9127");
        assert.strictEqual(seen["PRESSBED_BASE_URL"], "http://127.0.0.1:9127");
        assert.strictEqual(seen["PRESSBED_DATA_DIR"], "/var/lib/tailplan");
        assert.strictEqual(seen["HOME"], "/var/lib/tailplan");
        for (const suffix of [
          "SESSION_SECRET_FILE",
          "OIDC_CLIENT_SECRET_FILE",
          "PUBLIC_CF_TOKEN_FILE",
          "PUBLIC_SIGNING_KEY_FILE",
        ]) {
          // A blank value stays blank: nothing is staged, and the server trims it to "not set".
          for (const prefix of ["PRESSBED_", "TAILPLAN_"]) {
            assert.strictEqual((seen[prefix + suffix] ?? "").trim(), "", prefix + suffix);
          }
        }
        assert.deepStrictEqual(stagedFiles(result), asRoot ? ["upload-token"] : []);
      }),
    );
  }

  it.effect("passes a blank setting that the server resolves through unchanged", () =>
    withToken((dir, token) => {
      const environ = base(token, {
        PRESSBED_OWNER_LOGIN: " ",
        TAILPLAN_AUTH_MODES: "\t",
        PRESSBED_ADMIN_EMAILS: "",
      });
      const result = run(dir, environ, COMMAND);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.environment["PRESSBED_OWNER_LOGIN"], " ");
      assert.strictEqual(result.environment["TAILPLAN_AUTH_MODES"], "\t");
      assert.strictEqual(result.environment["PRESSBED_ADMIN_EMAILS"], "");
    }),
  );

  it.effect("applies defaults only when neither name is set", () =>
    withToken((dir, token) => {
      const result = run(dir, { PRESSBED_TOKEN_FILE: token }, COMMAND);
      assert.strictEqual(result.status, 0, result.stderr);
      const seen = result.environment;
      assert.strictEqual(seen["PRESSBED_HOST"], "0.0.0.0");
      assert.strictEqual(seen["PRESSBED_PORT"], "9127");
      assert.strictEqual(seen["PRESSBED_DATA_DIR"], "/var/lib/tailplan");
      assert.strictEqual(seen["PRESSBED_BASE_URL"], "http://127.0.0.1:9127");
      assert.strictEqual(seen["HOME"], "/var/lib/tailplan");
      assert.deepStrictEqual(
        Object.keys(seen).filter((name) => name.startsWith("TAILPLAN_")),
        [],
      );
    }),
  );

  it.effect("lets explicit values win under either name", () =>
    withToken((dir, token) => {
      const environ = {
        TAILPLAN_TOKEN_FILE: token,
        TAILPLAN_HOST: "127.0.0.1",
        PRESSBED_PORT: "9300",
        PRESSBED_DATA_DIR: join(dir, "data"),
        TAILPLAN_BASE_URL: "https://pods.example.test",
      };
      const result = run(dir, environ, COMMAND);
      assert.strictEqual(result.status, 0, result.stderr);
      const seen = result.environment;
      assert.strictEqual(seen["PRESSBED_HOST"], "127.0.0.1");
      assert.strictEqual(seen["PRESSBED_PORT"], "9300");
      assert.strictEqual(seen["PRESSBED_BASE_URL"], "https://pods.example.test");
      assert.strictEqual(seen["PRESSBED_DATA_DIR"], join(dir, "data"));
      assert.strictEqual(seen["HOME"], join(dir, "data"));
      assert.deepStrictEqual(
        Object.keys(seen).filter((name) => name.startsWith("TAILPLAN_")),
        [],
      );
      assert.include(result.stderr, "TAILPLAN_HOST is deprecated; use PRESSBED_HOST instead");
    }),
  );

  it.effect("accepts matching values under both names", () =>
    withToken((dir, token) => {
      const result = run(
        dir,
        base(token, { PRESSBED_PORT: "9300", TAILPLAN_PORT: "9300" }),
        COMMAND,
      );
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.environment["PRESSBED_PORT"], "9300");
      assert.notProperty(result.environment, "TAILPLAN_PORT");
    }),
  );

  for (const suffix of [
    "HOST",
    "PORT",
    "DATA_DIR",
    "BASE_URL",
    "SESSION_SECRET_FILE",
    "OIDC_CLIENT_SECRET_FILE",
    "PUBLIC_CF_TOKEN_FILE",
    "PUBLIC_SIGNING_KEY_FILE",
  ]) {
    it.effect(`fails and names both variables on different values for ${suffix}`, () =>
      withToken((dir, token) => {
        const environ = base(token, {
          [`PRESSBED_${suffix}`]: "one",
          [`TAILPLAN_${suffix}`]: "two",
        });
        const result = run(dir, environ, COMMAND);
        assert.notStrictEqual(result.status, 0);
        assert.include(result.stderr, `PRESSBED_${suffix}`);
        assert.include(result.stderr, `TAILPLAN_${suffix}`);
        assert.include(result.stderr, "different values");
        assert.isFalse(result.called);
        assert.deepStrictEqual(stagedFiles(result), []);
      }),
    );
  }

  it.effect("passes other optional settings through for the server to resolve", () =>
    withToken((dir, token) => {
      const environ = base(token, {
        PRESSBED_OWNER_LOGIN: "one",
        TAILPLAN_OWNER_LOGIN: "two",
        TAILPLAN_AUTH_MODES: "oidc",
      });
      const result = run(dir, environ, COMMAND);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.environment["PRESSBED_OWNER_LOGIN"], "one");
      assert.strictEqual(result.environment["TAILPLAN_OWNER_LOGIN"], "two");
      assert.strictEqual(result.environment["TAILPLAN_AUTH_MODES"], "oidc");
    }),
  );

  it.effect("fails on different token file names", () =>
    withToken((dir, token) => {
      const other = secret(dir, "other", "another\n");
      const result = run(dir, { PRESSBED_TOKEN_FILE: token, TAILPLAN_TOKEN_FILE: other }, COMMAND);
      assert.notStrictEqual(result.status, 0);
      assert.include(result.stderr, "TOKEN_FILE");
      assert.isFalse(result.called);
    }),
  );

  for (const content of ["", "\n", " \t\n  \n"]) {
    it.effect(`refuses an empty or blank token file (${JSON.stringify(content)})`, () =>
      inTempDir((dir) => {
        const empty = secret(dir, "empty", content);
        const result = run(dir, { PRESSBED_TOKEN_FILE: empty }, COMMAND);
        assert.notStrictEqual(result.status, 0);
        assert.include(result.stderr, "upload token is empty");
        assert.isFalse(result.called);
        assert.isFalse(existsSync(join(result.runtime, "upload-token")));
      }),
    );
  }

  it.effect("refuses a missing token file", () =>
    inTempDir((dir) => {
      const result = run(dir, { PRESSBED_TOKEN_FILE: join(dir, "absent") }, COMMAND);
      assert.notStrictEqual(result.status, 0);
      assert.include(result.stderr, "upload token cannot be read");
      assert.isFalse(result.called);
    }),
  );

  for (const asRoot of [true, false]) {
    it.effect(`fails closed on a named token file that is missing (root: ${asRoot})`, () =>
      inTempDir((dir) => {
        const result = run(dir, { PRESSBED_TOKEN_FILE: join(dir, "absent") }, COMMAND, { asRoot });
        assert.notStrictEqual(result.status, 0);
        assert.include(result.stderr, "upload token cannot be read");
        assert.isFalse(result.started);
      }),
    );

    it.effect(
      `exports nothing and lets the server bootstrap with no token source (root: ${asRoot})`,
      () =>
        inTempDir((dir) => {
          const result = run(dir, {}, COMMAND, { asRoot });
          assert.strictEqual(result.status, 0, result.stderr);
          assert.deepStrictEqual(
            Object.keys(result.environment).filter(
              (name) => name.endsWith("TOKEN_FILE") || name.endsWith("_TOKEN"),
            ),
            [],
          );
          assert.deepStrictEqual(stagedFiles(result), []);
        }),
    );

    for (const name of ["PRESSBED_TOKEN", "TAILPLAN_TOKEN"]) {
      it.effect(`leaves ${name} in the environment for the server (root: ${asRoot})`, () =>
        inTempDir((dir) => {
          const defaultToken = secret(dir, "default-token", "file-token\n");
          const result = run(dir, { [name]: "env-token" }, COMMAND, { asRoot, defaultToken });
          assert.strictEqual(result.status, 0, result.stderr);
          assert.strictEqual(result.environment[name], "env-token");
          assert.notProperty(result.environment, "PRESSBED_TOKEN_FILE");
          assert.deepStrictEqual(stagedFiles(result), []);
        }),
      );
    }

    it.effect(`treats a blank token in the environment as no token (root: ${asRoot})`, () =>
      inTempDir((dir) => {
        const defaultToken = secret(dir, "default-token", "file-token\n");
        const environ = { PRESSBED_TOKEN: "  ", TAILPLAN_TOKEN: "" };
        const result = run(dir, environ, COMMAND, { asRoot, defaultToken });
        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(
          result.environment["PRESSBED_TOKEN_FILE"],
          asRoot ? join(result.runtime, "upload-token") : defaultToken,
        );
      }),
    );
  }

  it.effect("does not let a token in the environment bypass a named token file", () =>
    inTempDir((dir) => {
      const environ = { PRESSBED_TOKEN: "env-token", PRESSBED_TOKEN_FILE: join(dir, "absent") };
      const result = run(dir, environ, COMMAND);
      assert.notStrictEqual(result.status, 0);
      assert.include(result.stderr, "upload token cannot be read");
    }),
  );

  it.effect("stages the default secret file when it exists", () =>
    inTempDir((dir) => {
      const defaultToken = secret(dir, "default-token", "file-token\n");
      const result = run(dir, {}, COMMAND, { defaultToken });
      assert.strictEqual(result.status, 0, result.stderr);
      const staged = join(result.runtime, "upload-token");
      assertStaged(staged, result.uid, result.gid);
      assert.strictEqual(readFileSync(staged, "utf8"), "file-token\n");
      assert.strictEqual(result.environment["PRESSBED_TOKEN_FILE"], staged);
    }),
  );

  it.effect("requires the default secret file to hold more than whitespace", () =>
    inTempDir((dir) => {
      const defaultToken = secret(dir, "default-token", " \n");
      const result = run(dir, {}, COMMAND, { defaultToken });
      assert.notStrictEqual(result.status, 0);
      assert.include(result.stderr, "upload token is empty");
      assert.isFalse(result.started);
    }),
  );

  it.effect("prefers a named token file to the default secret file", () =>
    withToken((dir, token) => {
      const defaultToken = secret(dir, "default-token", "file-token\n");
      const result = run(dir, base(token), COMMAND, { defaultToken });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(
        readFileSync(join(result.runtime, "upload-token"), "utf8"),
        readFileSync(token, "utf8"),
      );
    }),
  );

  it.effect("starts the command directly as a non-root user: no staging, no setpriv", () =>
    withToken((dir, token) => {
      const session = secret(dir, "session-source", "session-value\n");
      const environ = base(token, { TAILPLAN_SESSION_SECRET_FILE: session });
      const result = run(dir, environ, COMMAND, { asRoot: false });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.isFalse(result.called);
      assert.isTrue(result.ran);
      assert.deepStrictEqual(result.commandArgs, ["--flag", "two words"]);
      assert.deepStrictEqual(stagedFiles(result), []);
      const seen = result.environment;
      assert.strictEqual(seen["PRESSBED_TOKEN_FILE"], token);
      // Only the legacy name moves. The path stays: nothing was copied.
      assert.notProperty(seen, "PRESSBED_SESSION_SECRET_FILE");
      assert.strictEqual(seen["TAILPLAN_SESSION_SECRET_FILE"], session);
      assert.strictEqual(seen["PRESSBED_HOST"], "0.0.0.0");
      assert.strictEqual(seen["HOME"], "/var/lib/tailplan");
    }),
  );

  it.effect("moves a legacy token file name to the new name as a non-root user", () =>
    withToken((dir, token) => {
      const result = run(dir, { TAILPLAN_TOKEN_FILE: token }, COMMAND, { asRoot: false });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.environment["PRESSBED_TOKEN_FILE"], token);
      assert.notProperty(result.environment, "TAILPLAN_TOKEN_FILE");
    }),
  );

  it.effect("still requires a command and still fails on conflicts as a non-root user", () =>
    withToken((dir, token) => {
      assert.strictEqual(run(subdir(dir, "first"), base(token), [], { asRoot: false }).status, 1);
      const conflict = run(
        subdir(dir, "second"),
        base(token, { PRESSBED_PORT: "1", TAILPLAN_PORT: "2" }),
        COMMAND,
        { asRoot: false },
      );
      assert.notStrictEqual(conflict.status, 0);
      assert.include(conflict.stderr, "different values");
      assert.isFalse(conflict.started);
    }),
  );

  for (const [name, label] of [
    ["SESSION_SECRET_FILE", "session secret"],
    ["OIDC_CLIENT_SECRET_FILE", "OIDC client secret"],
  ] as const) {
    for (const prefix of ["PRESSBED_", "TAILPLAN_"]) {
      it.effect(`requires ${prefix}${name} to exist and hold more than whitespace`, () =>
        withToken((dir, token) => {
          const blank = secret(dir, "blank", "  \n");
          const emptyRun = run(
            subdir(dir, "first"),
            base(token, { [prefix + name]: blank }),
            COMMAND,
          );
          assert.notStrictEqual(emptyRun.status, 0);
          assert.include(emptyRun.stderr, `${label} is empty`);
          assert.isFalse(emptyRun.called);
          const absent = join(dir, "absent");
          const missingRun = run(
            subdir(dir, "second"),
            base(token, { [prefix + name]: absent }),
            COMMAND,
          );
          assert.notStrictEqual(missingRun.status, 0);
          assert.include(missingRun.stderr, `${label} cannot be read`);
          assert.isFalse(missingRun.called);
        }),
      );
    }
  }

  it.effect("stages secrets as 0400 runtime files and points the paths at them", () =>
    withToken((dir, token) => {
      const session = secret(dir, "session-source", "session-value\n");
      const oidc = secret(dir, "oidc-source", "oidc-value\n");
      const environ = base(token, {
        TAILPLAN_SESSION_SECRET_FILE: session,
        PRESSBED_OIDC_CLIENT_SECRET_FILE: oidc,
      });
      const result = run(dir, environ, COMMAND);
      assert.strictEqual(result.status, 0, result.stderr);
      const info = statSync(result.runtime);
      assert.strictEqual(info.mode & 0o777, 0o700);
      assert.deepStrictEqual([info.uid, info.gid], [result.uid, result.gid]);
      for (const [name, source] of [
        ["upload-token", token],
        ["session-secret", session],
        ["oidc-client-secret", oidc],
      ] as const) {
        assertStaged(join(result.runtime, name), result.uid, result.gid);
        assert.strictEqual(
          readFileSync(join(result.runtime, name), "utf8"),
          readFileSync(source, "utf8"),
        );
      }
      const seen = result.environment;
      assert.strictEqual(seen["PRESSBED_TOKEN_FILE"], join(result.runtime, "upload-token"));
      assert.strictEqual(
        seen["PRESSBED_SESSION_SECRET_FILE"],
        join(result.runtime, "session-secret"),
      );
      assert.strictEqual(
        seen["PRESSBED_OIDC_CLIENT_SECRET_FILE"],
        join(result.runtime, "oidc-client-secret"),
      );
      for (const legacy of [
        "TAILPLAN_TOKEN_FILE",
        "TAILPLAN_SESSION_SECRET_FILE",
        "TAILPLAN_OIDC_CLIENT_SECRET_FILE",
      ]) {
        assert.notProperty(seen, legacy);
      }
    }),
  );

  it.effect("stages only the token when no other secret is set", () =>
    withToken((dir, token) => {
      const result = run(dir, { TAILPLAN_TOKEN_FILE: token }, COMMAND);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(stagedFiles(result), ["upload-token"]);
      const seen = result.environment;
      assert.strictEqual(seen["PRESSBED_TOKEN_FILE"], join(result.runtime, "upload-token"));
      assert.notProperty(seen, "TAILPLAN_TOKEN_FILE");
      assert.notProperty(seen, "PRESSBED_SESSION_SECRET_FILE");
      assert.notProperty(seen, "PRESSBED_OIDC_CLIENT_SECRET_FILE");
    }),
  );

  it.effect("replaces links planted before the run and leaves their targets untouched", () =>
    withToken((dir, token) => {
      const victim = join(dir, "victim");
      writeFileSync(victim, "keep me\n");
      chmodSync(victim, 0o644);
      const oidc = secret(dir, "oidc-source", "oidc-value\n");
      const result = run(dir, base(token, { PRESSBED_OIDC_CLIENT_SECRET_FILE: oidc }), COMMAND, {
        before: (runtime) => {
          mkdirSync(runtime, { mode: 0o700 });
          symlinkSync(victim, join(runtime, "upload-token"));
          symlinkSync(join(dir, "nowhere"), join(runtime, "oidc-client-secret"));
        },
      });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(readFileSync(victim, "utf8"), "keep me\n");
      assert.strictEqual(statSync(victim).mode & 0o777, 0o644);
      assert.isFalse(existsSync(join(dir, "nowhere")));
      for (const [name, source] of [
        ["upload-token", token],
        ["oidc-client-secret", oidc],
      ] as const) {
        assertStaged(join(result.runtime, name), result.uid, result.gid);
        assert.strictEqual(
          readFileSync(join(result.runtime, name), "utf8"),
          readFileSync(source, "utf8"),
        );
      }
    }),
  );

  it.effect("drops privileges through setpriv before the command", () =>
    withToken((dir, token) => {
      const result = run(dir, base(token), COMMAND);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(result.setprivArgs, [
        `--reuid=${result.uid}`,
        `--regid=${result.gid}`,
        "--clear-groups",
        "--",
        "pressbed-server",
        "--flag",
        "two words",
      ]);
    }),
  );

  it.effect("lets no setting change the runtime user or folder", () =>
    withToken((dir, token) => {
      const hostile = base(token, {
        RUNTIME_UID: "0",
        RUNTIME_GID: "0",
        RUNTIME_DIRECTORY: "/etc",
        STAGING_OWNER: "1:1",
        PRESSBED_RUNTIME_UID: "0",
        TAILPLAN_RUNTIME_DIRECTORY: "/etc",
      });
      const result = run(dir, hostile, COMMAND);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(result.setprivArgs.slice(0, 3), [
        `--reuid=${result.uid}`,
        `--regid=${result.gid}`,
        "--clear-groups",
      ]);
      assert.isTrue(existsSync(join(result.runtime, "upload-token")));
      assert.isFalse(existsSync("/etc/upload-token"));
    }),
  );

  it.effect("keeps values with spaces and quotes intact", () =>
    withToken((dir, token) => {
      const owner = 'o\'wner "x" $HOME `id`';
      const dataDir = join(dir, "data dir");
      const result = run(
        dir,
        base(token, { PRESSBED_OWNER_LOGIN: owner, PRESSBED_DATA_DIR: dataDir }),
        COMMAND,
      );
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.environment["PRESSBED_OWNER_LOGIN"], owner);
      assert.strictEqual(result.environment["HOME"], dataDir);
    }),
  );

  describe("internet link settings", () => {
    const PUBLIC_SUFFIXES = [
      "PUBLIC_HOST_S",
      "PUBLIC_HOST_SHARE",
      "PUBLIC_CF_ACCOUNT_ID",
      "PUBLIC_CF_PROJECT",
      "PUBLIC_CF_TOKEN_FILE",
      "PUBLIC_SIGNING_KEY_FILE",
      "PUBLIC_SIGNING_KID",
      "PUBLIC_PUBLIC_KEYS_FILE",
      "PUBLIC_SCANNER_RULES_FILE",
      "PUBLIC_STATE_DIR",
      "PUBLIC_API_BASE",
    ] as const;

    it.effect("are optional and pass through", () =>
      withToken((dir, token) => {
        const unset = run(dir, base(token), COMMAND);
        assert.strictEqual(unset.status, 0, unset.stderr);
        assert.deepStrictEqual(
          Object.keys(unset.environment).filter((name) => name.includes("PUBLIC_")),
          [],
        );
        const values: Record<string, string> = { ...base(token) };
        for (const suffix of PUBLIC_SUFFIXES) {
          if (!suffix.endsWith("TOKEN_FILE") && !suffix.endsWith("SIGNING_KEY_FILE")) {
            values[`PRESSBED_${suffix}`] = `value-${suffix}`;
          }
        }
        values["PRESSBED_PUBLIC_HOST"] = "share.example.test";
        values["PRESSBED_PUBLIC_SWEEP_INTERVAL"] = "1h";
        const result = run(subdir(dir, "other"), values, COMMAND);
        assert.strictEqual(result.status, 0, result.stderr);
        // The token file is the one setting that moves: the script stages it.
        const passed = Object.entries(values).filter(([name]) => name !== "PRESSBED_TOKEN_FILE");
        for (const [name, value] of passed) {
          assert.strictEqual(result.environment[name], value, name);
        }
      }),
    );

    it.effect("stage their secrets as 0400 runtime files", () =>
      withToken((dir, token) => {
        const cfToken = secret(dir, "cf-token-source", "cf-token-value\n", 0o600);
        const signing = secret(
          dir,
          "signing-source",
          "-----BEGIN PRIVATE KEY-----\nAA\n-----END PRIVATE KEY-----\n",
          0o600,
        );
        const environ = base(token, {
          PRESSBED_PUBLIC_HOST_S: "s.example.test",
          PRESSBED_PUBLIC_HOST_SHARE: "share.example.test",
          PRESSBED_PUBLIC_CF_ACCOUNT_ID: "acct",
          PRESSBED_PUBLIC_CF_PROJECT: "proj",
          PRESSBED_PUBLIC_CF_TOKEN_FILE: cfToken,
          TAILPLAN_PUBLIC_SIGNING_KEY_FILE: signing,
        });
        const result = run(dir, environ, COMMAND);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.deepStrictEqual(stagedFiles(result), [
          "public-cf-token",
          "public-signing-key",
          "upload-token",
        ]);
        for (const [name, source] of [
          ["public-cf-token", cfToken],
          ["public-signing-key", signing],
        ] as const) {
          assertStaged(join(result.runtime, name), result.uid, result.gid);
          assert.strictEqual(
            readFileSync(join(result.runtime, name), "utf8"),
            readFileSync(source, "utf8"),
          );
        }
        const seen = result.environment;
        assert.strictEqual(
          seen["PRESSBED_PUBLIC_CF_TOKEN_FILE"],
          join(result.runtime, "public-cf-token"),
        );
        assert.strictEqual(
          seen["PRESSBED_PUBLIC_SIGNING_KEY_FILE"],
          join(result.runtime, "public-signing-key"),
        );
        assert.notProperty(seen, "TAILPLAN_PUBLIC_SIGNING_KEY_FILE");
        assert.strictEqual(seen["PRESSBED_PUBLIC_HOST_S"], "s.example.test");
        // No secret value reaches the environment.
        assert.deepStrictEqual(
          Object.values(seen).filter((value) => value.includes("cf-token-value")),
          [],
        );
      }),
    );

    it.effect("leave a missing secret file for the server to refuse", () =>
      withToken((dir, token) => {
        const absent = join(dir, "absent");
        const environ = base(token, {
          PRESSBED_PUBLIC_CF_TOKEN_FILE: absent,
          PRESSBED_PUBLIC_SIGNING_KEY_FILE: absent,
        });
        const result = run(dir, environ, COMMAND);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.deepStrictEqual(stagedFiles(result), ["upload-token"]);
        assert.strictEqual(result.environment["PRESSBED_PUBLIC_CF_TOKEN_FILE"], absent);
      }),
    );
  });
});
