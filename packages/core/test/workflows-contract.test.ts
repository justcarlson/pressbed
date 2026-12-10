/**
 * The CI and release workflows, held to their contract.
 *
 * Nothing here greps a script for a line of text where a run can answer the question:
 *
 * - `ci_scope.py` runs against real merge commits in temp repos, and against its own self-test.
 * - The `quality-gate` script is cut out of `ci.yml` and runs against fake `needs` results.
 * - The release tag check is cut out of `release.yml` and runs against a bare origin with real
 *   SSH-signed, lightweight, unsigned, foreign-signed and stale tags.
 * - The version check of `container.yml` runs in a temp folder that holds a `pyproject.toml` and
 *   a `package.json`, so the check can move from one to the other and this test still holds.
 * - `check_junit.py` runs against good and bad reports.
 *
 * The rest parses the workflows as YAML and asserts on the structure: needs, permissions, pins
 * and step order. The parse uses the failsafe schema, so every scalar is a string, as in the
 * Python tests this file replaces.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const CHECKOUT = join(import.meta.dirname, "..", "..", "..");
const WORKFLOWS = join(CHECKOUT, ".github", "workflows");
const SCOPE_SCRIPT = join(CHECKOUT, ".github", "scripts", "ci_scope.py");
const SIGNERS_FILE = join(CHECKOUT, ".github", "release-allowed-signers");
const DEPENDABOT_FILE = join(CHECKOUT, ".github", "dependabot.yml");
const JUNIT_SCRIPT = join(CHECKOUT, "tests", "check_junit.py");
const PACKAGE_FILE = join(CHECKOUT, "package.json");

// ---------------------------------------------------------------------------------------------
// Parsed workflows
// ---------------------------------------------------------------------------------------------

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly if?: string;
  readonly shell?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly with?: Readonly<Record<string, string>>;
}

interface Job {
  readonly needs?: string | ReadonlyArray<string>;
  readonly if?: string;
  readonly uses?: string;
  readonly strategy?: unknown;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly steps?: ReadonlyArray<Step>;
  readonly "timeout-minutes"?: string;
  readonly "continue-on-error"?: string;
}

interface Workflow {
  readonly on: Readonly<Record<string, unknown>>;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly jobs: Readonly<Record<string, Job>>;
}

const readText = (path: string): string => readFileSync(path, "utf8");
const loadYaml = (path: string): unknown => parse(readText(path), { schema: "failsafe" });
const workflow = (name: string): Workflow => loadYaml(join(WORKFLOWS, name)) as Workflow;
const job = (wf: Workflow, name: string): Job => wf.jobs[name] ?? {};
const steps = (j: Job): ReadonlyArray<Step> => j.steps ?? [];
const needs = (j: Job): ReadonlyArray<string> =>
  typeof j.needs === "string" ? [j.needs] : (j.needs ?? []);
const commands = (j: Job): string =>
  steps(j)
    .map((s) => s.run ?? "")
    .join("\n");
const stepUsing = (j: Job, action: string): Step =>
  steps(j).find((s) => (s.uses ?? "").startsWith(`${action}@`)) ?? {};
const stepNamed = (j: Job, name: string): Step => steps(j).find((s) => s.name === name) ?? {};
const indexWhere = (j: Job, test: (s: Step) => boolean): number => steps(j).findIndex(test);

const CI = workflow("ci.yml");
const RELEASE = workflow("release.yml");
const CONTAINER = workflow("container.yml");
const WORKFLOW_FILES = [
  ["ci.yml", CI],
  ["release.yml", RELEASE],
  ["container.yml", CONTAINER],
] as const;

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) })),
);

const PINNED_ACTION = /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/;

// ---------------------------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------------------------

const PATH = process.env["PATH"] ?? "/usr/bin:/bin";

const withTemp = <A>(body: (dir: string) => A): Effect.Effect<A> =>
  Effect.scoped(
    Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "pressbed-workflows-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      ),
      body,
    ),
  );

const quiet = (name: string, body: () => void): void => {
  it.effect(name, () => Effect.sync(body));
};

const inTemp = (name: string, body: (dir: string) => void): void => {
  it.effect(name, () => withTemp(body));
};

const gitEnv = (home: string): Record<string, string> => ({
  PATH,
  HOME: home,
  // Git writes its signing buffer to a temp file.
  TMPDIR: home,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});

const git = (cwd: string, home: string, ...args: ReadonlyArray<string>): string => {
  const result = spawnSync("git", [...args], { cwd, env: gitEnv(home), encoding: "utf8" });
  assert.strictEqual(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const write = (path: string, text: string): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

// ---------------------------------------------------------------------------------------------
// ci_scope.py
// ---------------------------------------------------------------------------------------------

type Lanes = Readonly<Record<string, string>>;

const runScope = (cwd: string, event: string, extra: Readonly<Record<string, string>> = {}) => {
  const output = join(cwd, "scope-output.txt");
  writeFileSync(output, "");
  const result = spawnSync("python3", [SCOPE_SCRIPT], {
    cwd,
    encoding: "utf8",
    env: { PATH, HOME: cwd, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output, ...extra },
  });
  const lanes: Lanes = Object.fromEntries(
    readText(output)
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  return { status: result.status, stderr: result.stderr, lanes };
};

/** The merge commit a pull request run checks out: `HEAD^1` is the base. */
const mergeCommit = (dir: string, path: string): string => {
  git(dir, dir, "init", "-q", "-b", "main");
  write(join(dir, "README.md"), "base\n");
  git(dir, dir, "add", ".");
  git(dir, dir, "commit", "-q", "-m", "base");
  git(dir, dir, "checkout", "-q", "-b", "change");
  write(join(dir, path), "x\n");
  git(dir, dir, "add", ".");
  git(dir, dir, "commit", "-q", "-m", path);
  git(dir, dir, "checkout", "-q", "main");
  git(dir, dir, "merge", "-q", "--no-ff", "--no-edit", "change");
  return dir;
};

const lanesOn = (lanes: Lanes): ReadonlyArray<string> =>
  Object.keys(lanes)
    .filter((lane) => lanes[lane] === "true")
    .sort();

/** What `pull_request` decides for a change to this one path. */
const scopeFor = (path: string): ReadonlyArray<string> =>
  Effect.runSync(
    withTemp((dir) => {
      const result = runScope(mergeCommit(dir, path), "pull_request");
      assert.strictEqual(result.status, 0, result.stderr);
      return lanesOn(result.lanes);
    }),
  );

const LANES = ["container", "python_cli"] as const;
const ALL: ReadonlyArray<string> = [...LANES];

describe("ci_scope.py", () => {
  quiet("passes its own self-test", () => {
    const result = spawnSync("python3", [SCOPE_SCRIPT, "--self-test"], { encoding: "utf8" });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.include(result.stdout, "self-test passed");
  });

  quiet("rejects an unknown argument", () => {
    assert.strictEqual(
      spawnSync("python3", [SCOPE_SCRIPT, "--nope"], { encoding: "utf8" }).status,
      2,
    );
  });

  inTemp("has a rule and an output for exactly the lanes that ci.yml reads", (dir) => {
    const full = runScope(dir, "workflow_dispatch");
    assert.deepStrictEqual(
      Object.keys(full.lanes).sort(),
      Object.keys(job(CI, "lint").outputs ?? {}).sort(),
    );
    // Every lane has a rule: a docs-only change can skip it, and an unnamed file turns it on.
    for (const lane of Object.keys(full.lanes)) assert.include(ALL, lane);
    assert.deepStrictEqual(scopeFor("docs/guide.md"), []);
    assert.deepStrictEqual(scopeFor("brand-new-top-level-file"), ALL);
  });

  for (const path of [
    "brand-new-top-level-file",
    ".github/scripts/other.py",
    ".github/workflows/ci.yml",
  ]) {
    quiet(`runs every lane for ${path}`, () => {
      assert.deepStrictEqual(scopeFor(path), ALL);
    });
  }

  const PYTHON_FILES = [
    ...readdirSync(join(CHECKOUT, "tests"))
      .filter((name) => name.endsWith(".py"))
      .map((name) => `tests/${name}`),
    "tailplan_cli.py",
    "pressbed_cli.py",
    "pressbed_brand.py",
    "pyproject.toml",
    "uv.lock",
    "docker-entrypoint.sh",
    "README.md",
    "package.json",
    "tailplan_ui/registry.py",
    "packages/ui/assets/css/base.css",
  ];
  for (const path of PYTHON_FILES) {
    quiet(`keeps the Python lane on for ${path}`, () => {
      assert.include(scopeFor(path), "python_cli");
    });
  }

  quiet("keeps the retired Python server gone", () => {
    for (const path of [
      "tailplan_server.py",
      "pressbed_server.py",
      "tailplan_themes/__init__.py",
      "tailplan_web/render.py",
    ]) {
      assert.isFalse(existsSync(join(CHECKOUT, path)), path);
    }
  });

  inTemp("reads the pull request diff from the merge commit", (dir) => {
    const result = runScope(mergeCommit(dir, "docs/guide.md"), "pull_request");
    assert.deepStrictEqual(result.lanes, { python_cli: "false", container: "false" });
  });

  const SCOPES: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ["packages/server/src/main.ts", ["container"]],
    ["pnpm-lock.yaml", ["container"]],
    ["packages/evals-ui/package.json", ["container"]],
    ["packages/evals-ui/src/checks.ts", []],
    ["packages/evals-ui/test/evals-ui.test.ts", []],
    ["evals/ui/rubric.json", []],
    ["Dockerfile", ["container"]],
    ["uv.lock", ["python_cli"]],
    ["tailplan_cli.py", ["python_cli"]],
    ["tailplan_ui/registry.py", ["python_cli"]],
    ["packages/ui/assets/css/base.css", ["container", "python_cli"]],
    ["docker-entrypoint.sh", ["container", "python_cli"]],
    ["package.json", ["container", "python_cli"]],
  ];
  for (const [path, lanes] of SCOPES) {
    quiet(`scopes ${path} to ${lanes.join(" + ") || "no lane"}`, () => {
      assert.deepStrictEqual(scopeFor(path), lanes);
    });
  }

  for (const [event, ref] of [
    ["workflow_dispatch", ""],
    ["workflow_call", ""],
    ["push", "refs/tags/v1.0.0"],
    ["schedule", ""],
  ] as const) {
    inTemp(`runs every lane on ${event} ${ref}`.trim(), (dir) => {
      const result = runScope(mergeCommit(dir, "docs/guide.md"), event, { GITHUB_REF: ref });
      assert.deepStrictEqual(result.lanes, { python_cli: "true", container: "true" });
    });
  }

  inTemp("warms only the install lanes on a branch push", (dir) => {
    const result = runScope(mergeCommit(dir, "uv.lock"), "push", { GITHUB_REF: "refs/heads/main" });
    assert.deepStrictEqual(result.lanes, { python_cli: "true", container: "false" });
  });

  inTemp("runs every lane when the diff fails", (dir) => {
    git(dir, dir, "init", "-q", "-b", "main");
    const result = runScope(dir, "pull_request");
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(result.lanes, { python_cli: "true", container: "true" });
  });
});

// ---------------------------------------------------------------------------------------------
// ci.yml: the gate, the wiring, the lanes
// ---------------------------------------------------------------------------------------------

const SCOPED_JOBS: Readonly<Record<string, string>> = {
  "python-cli": "python_cli",
  container: "container",
};

type Results = Record<string, { result: string; outputs?: Record<string, string> }>;

/** The gate script is a heredoc: `python3 - <<'PY' ... PY`. Run its body on fake results. */
const runGate = (results: Results) => {
  const script = steps(job(CI, "quality-gate")).find((s) => s.run !== undefined)?.run ?? "";
  const body = script.split("<<'PY'\n")[1]?.split("\nPY")[0] ?? "";
  assert.notStrictEqual(body, "", "the gate script has a heredoc body");
  return spawnSync("python3", ["-I", "-c", body], {
    env: { RESULTS: JSON.stringify(results) },
    encoding: "utf8",
  });
};

/** `needs` results where every job passed and every scoped job ran. */
const gateResults = (
  scopeOutputs: Readonly<Record<string, string>> = {},
  overrides: Readonly<Record<string, string>> = {},
): Results => {
  const outputs: Record<string, string> = {
    ...Object.fromEntries(Object.values(SCOPED_JOBS).map((key) => [key, "true"])),
    ...scopeOutputs,
  };
  const results: Results = {
    lint: { result: "success", outputs },
    node: { result: "success" },
    ...Object.fromEntries(
      Object.entries(SCOPED_JOBS).map(([name, key]) => [
        name,
        { result: outputs[key] === "true" ? "success" : "skipped" },
      ]),
    ),
  };
  return {
    ...results,
    ...Object.fromEntries(Object.entries(overrides).map(([name, result]) => [name, { result }])),
  };
};

const BAD_RESULTS = ["failure", "cancelled", "skipped"] as const;

describe("ci.yml", () => {
  quiet("requires every lane in the one gate", () => {
    const jobs = CI.jobs;
    assert.deepStrictEqual(Object.keys(jobs).sort(), [
      "container",
      "lint",
      "node",
      "python-cli",
      "quality-gate",
    ]);
    const gate = job(CI, "quality-gate");
    assert.deepStrictEqual([...needs(gate)].sort(), ["container", "lint", "node", "python-cli"]);
    assert.strictEqual(gate.if, "always()");
    for (const [name, key] of Object.entries(SCOPED_JOBS)) {
      assert.deepStrictEqual(needs(job(CI, name)), ["lint"]);
      assert.strictEqual(job(CI, name).if, `needs.lint.outputs.${key} == 'true'`);
    }
    for (const name of ["lint", "node"]) assert.notProperty(job(CI, name), "if");
    for (const name of Object.keys(jobs)) {
      assert.notProperty(job(CI, name), "continue-on-error");
      for (const step of steps(job(CI, name))) {
        assert.notProperty(step, "continue-on-error", name);
      }
    }
  });

  quiet("passes a full run and a fully scoped run", () => {
    assert.strictEqual(runGate(gateResults()).status, 0);
    const scopedOut = Object.fromEntries(Object.values(SCOPED_JOBS).map((key) => [key, "false"]));
    assert.strictEqual(runGate(gateResults(scopedOut)).status, 0);
  });

  for (const name of ["lint", "node"]) {
    for (const result of BAD_RESULTS) {
      quiet(`fails the gate when ${name} is ${result}`, () => {
        assert.notStrictEqual(runGate(gateResults({}, { [name]: result })).status, 0);
      });
    }
  }

  for (const [name, key] of Object.entries(SCOPED_JOBS)) {
    for (const result of BAD_RESULTS) {
      quiet(`fails the gate when the required ${name} job is ${result}`, () => {
        assert.notStrictEqual(runGate(gateResults({}, { [name]: result })).status, 0);
      });
    }
    quiet(`accepts a skipped ${name} job only when the scope said false`, () => {
      assert.strictEqual(runGate(gateResults({ [key]: "false" })).status, 0);
      for (const result of ["failure", "cancelled", "success"]) {
        assert.notStrictEqual(
          runGate(gateResults({ [key]: "false" }, { [name]: result })).status,
          0,
        );
      }
    });
  }

  quiet("fails the gate closed when the scope gave no answer", () => {
    const failed: Results = {
      ...gateResults(),
      lint: { result: "failure", outputs: {} },
      ...Object.fromEntries(Object.keys(SCOPED_JOBS).map((name) => [name, { result: "skipped" }])),
    };
    assert.notStrictEqual(runGate(failed).status, 0);
    const noOutput: Results = {
      ...gateResults(),
      lint: { result: "success", outputs: { container: "true" } },
    };
    assert.notStrictEqual(runGate(noOutput).status, 0);
    const missing = Object.fromEntries(
      Object.entries(gateResults()).filter(([name]) => name !== "python-cli"),
    );
    assert.notStrictEqual(runGate(missing).status, 0);
  });

  quiet("scopes pull requests and lets only lockfiles wake the cache warmer", () => {
    assert.deepStrictEqual(Object.keys(CI.on).sort(), [
      "pull_request",
      "push",
      "workflow_call",
      "workflow_dispatch",
    ]);
    assert.deepStrictEqual(CI.on["pull_request"], {
      types: ["opened", "reopened", "synchronize", "ready_for_review"],
    });
    assert.deepStrictEqual(CI.on["push"], {
      branches: ["main"],
      paths: ["pnpm-lock.yaml", "uv.lock"],
    });
    const lint = job(CI, "lint");
    assert.deepStrictEqual(lint.outputs, {
      python_cli: "${{ steps.scope.outputs.python_cli }}",
      container: "${{ steps.scope.outputs.container }}",
    });
    assert.include(commands(lint), "python3 .github/scripts/ci_scope.py");
    assert.strictEqual(stepUsing(lint, "actions/checkout").with?.["fetch-depth"], "2");
  });

  quiet("folds the standalone lint workflows into ci.yml", () => {
    for (const gone of ["workflow-lint.yml", "pr-body.yml"]) {
      assert.isFalse(existsSync(join(WORKFLOWS, gone)), gone);
    }
    const lint = job(CI, "lint");
    const script = commands(lint);
    assert.include(script, "actionlint");
    assert.include(script, "ci_scope.py --self-test");
    assert.include(script, "tests/check_ste100.py");
    assert.property(stepNamed(lint, "Install verified actionlint").env ?? {}, "ACTIONLINT_SHA256");
    const body = steps(lint).find((s) => "PR_BODY" in (s.env ?? {})) ?? {};
    assert.strictEqual(
      body.if,
      "github.event_name == 'pull_request' && github.event.pull_request.user.type != 'Bot'",
    );
  });

  quiet("uses no matrix and no test-count ratchet", () => {
    for (const name of Object.keys(CI.jobs)) {
      assert.notProperty(job(CI, name), "strategy", name);
      assert.notInclude(commands(job(CI, name)), "--minimum", name);
    }
    assert.include(commands(job(CI, "node")), "check_junit.py");
  });

  quiet("grants read-only permissions, pins every action and locks every install", () => {
    assert.deepStrictEqual(CI.permissions, { contents: "read" });
    assert.property(CI.on, "workflow_call");
    for (const [name, j] of Object.entries(CI.jobs)) {
      assert.isAtMost(Number(j["timeout-minutes"]), 15, name);
      for (const step of steps(j)) {
        assert.isTrue(
          step.uses === undefined || PINNED_ACTION.test(step.uses),
          `${name}: ${step.uses}`,
        );
        if ((step.uses ?? "").startsWith("actions/checkout@")) {
          assert.strictEqual(step.with?.["persist-credentials"], "false", name);
        }
      }
    }
    assert.include(commands(job(CI, "python-cli")), "uv sync --locked");
    assert.include(commands(job(CI, "node")), "pnpm install --frozen-lockfile");
    const dependabot = loadYaml(DEPENDABOT_FILE) as {
      readonly updates: ReadonlyArray<{ readonly schedule: { readonly interval: string } }>;
    };
    assert.deepStrictEqual(
      [...new Set(dependabot.updates.map((u) => u.schedule.interval))],
      ["monthly"],
    );
  });

  quiet("runs every package test in the node lane and rejects skips", () => {
    const node = job(CI, "node");
    const script = commands(node);
    for (const required of [
      "npm install --global pnpm@12.23.0",
      "pnpm install --frozen-lockfile",
      "pnpm run ci",
      "check_junit.py test-results/vitest.xml",
    ]) {
      assert.include(script, required);
    }
    assert.strictEqual(stepUsing(node, "actions/setup-node").with?.["node-version"], "26");
    const manifest = decodeManifest(readText(PACKAGE_FILE));
    assert.include(manifest.scripts["test:ci"], "--reporter=junit");
    assert.include(manifest.scripts["test:ci"], "test-results/vitest.xml");
    assert.isTrue((manifest.scripts["ci"] ?? "").endsWith("pnpm run test:ci"));
    // The committed npm bundle must match its source, and the packed package must run from an
    // empty folder. The smoke script is the one file that the step runs.
    assert.include(script, "pnpm run build:cli && git diff --exit-code npm/bin/pressbed.mjs");
    assert.include(script, "bash .github/scripts/npm-smoke.sh");
    assert.strictEqual(manifest.scripts["build:cli"], "node packages/cli/build.ts");
  });

  quiet("runs the Python lane on one Python and rejects skips", () => {
    const python = job(CI, "python-cli");
    const script = commands(python);
    assert.notProperty(python, "strategy");
    assert.strictEqual(stepUsing(python, "actions/setup-python").with?.["python-version"], "3.13");
    for (const required of [
      "pytest -q -rs --strict-config --strict-markers",
      "--junitxml=test-results/unit.xml",
      "check_junit.py test-results/unit.xml",
      "check_junit.py test-results/system.xml",
      "bash tests/smoke.sh",
      "check_distribution.py",
      'pressbed" --version',
      "system_publisher_installer",
    ]) {
      assert.include(script, required);
    }
    for (const retired of ["pressbed-server", "playwright", "--extra oidc", "-n auto"]) {
      assert.notInclude(script, retired);
    }
  });

  quiet("cannot satisfy the packaging check with checkout imports", () => {
    const script = commands(job(CI, "python-cli"));
    for (const required of [
      "uv build",
      "dist/*.whl dist/*.tar.gz",
      "uv venv",
      "uv pip install",
      'cd "$RUNNER_TEMP"',
      '" -I ',
      "check_distribution.py",
    ]) {
      assert.include(script, required);
    }
  });

  quiet("smoke tests the hardened image and requires it to hold no Python", () => {
    const script = commands(job(CI, "container"));
    for (const required of [
      "docker build",
      "command -v python || command -v python3",
      "--read-only",
      "--cap-drop=ALL",
      "--cap-add=SETUID",
      "--cap-add=SETGID",
      "no-new-privileges:true",
      "--tmpfs /tmp",
      "--tmpfs /run/tailplan",
      "10001 10001 10001 10001",
      "400 10001:10001",
      "touch /app/should-fail",
      "pressbed-server healthcheck",
      "tailplan-server --help",
      "/api/uploads",
      "/share",
      "--request DELETE",
    ]) {
      assert.include(script, required);
    }
    // No step builds, copies or runs anything from the Python client.
    assert.notInclude(script.replace("command -v python || command -v python3", ""), "python");
    assert.notInclude(script, "tailplan_ui");
  });
});

// ---------------------------------------------------------------------------------------------
// check_junit.py
// ---------------------------------------------------------------------------------------------

const junit = (dir: string, content: string) => {
  const report = join(dir, "results.xml");
  writeFileSync(report, content);
  return spawnSync("python3", [JUNIT_SCRIPT, report], { encoding: "utf8" });
};

describe("check_junit.py", () => {
  for (const content of [
    "<testsuites/>",
    ...["failure", "error", "skipped"].map(
      (tag) => `<testsuite><testcase><${tag}/></testcase></testsuite>`,
    ),
    "broken",
  ]) {
    inTemp(`rejects ${content}`, (dir) => {
      assert.notStrictEqual(junit(dir, content).status, 0);
    });
  }

  inTemp("accepts a complete pass", (dir) => {
    const result = junit(
      dir,
      "<testsuites><testsuite><testcase/><testcase/></testsuite></testsuites>",
    );
    assert.strictEqual(result.status, 0, result.stderr);
    assert.include(result.stdout, "2 required tests passed");
  });

  quiet("rejects a missing report", () => {
    assert.notStrictEqual(
      spawnSync("python3", [JUNIT_SCRIPT, join(tmpdir(), "pressbed-no-such-report.xml")], {
        encoding: "utf8",
      }).status,
      0,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// release.yml
// ---------------------------------------------------------------------------------------------

const RELEASE_VERSION = "1.2.3";
const TAG = `v${RELEASE_VERSION}`;

interface TagSetup {
  /** `signed`, `foreign`, `unsigned` (annotated) or `lightweight`. */
  readonly kind: "signed" | "foreign" | "unsigned" | "lightweight";
  /** Push another commit to main after tagging, so the tag no longer names main. */
  readonly stale?: boolean;
}

const keygen = (dir: string, name: string): string => {
  const key = join(dir, name);
  const result = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", key], {
    encoding: "utf8",
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return key;
};

/** Run the "Verify the release tag" step against a bare origin that holds a real tag. */
const verifyTag = (dir: string, setup: TagSetup) => {
  const script = stepNamed(job(RELEASE, "verify-tag"), "Verify the release tag").run ?? "";
  assert.notStrictEqual(script, "");
  const origin = join(dir, "origin.git");
  const maker = join(dir, "maker");
  const work = join(dir, "work");
  git(dir, dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, dir, "clone", "-q", origin, maker);
  const release = keygen(dir, "release");
  const foreign = keygen(dir, "foreign");
  write(
    join(maker, ".github", "release-allowed-signers"),
    `taildoc-release ${readText(`${release}.pub`)}`,
  );
  write(join(maker, "README.md"), "release\n");
  git(maker, dir, "add", ".");
  git(maker, dir, "commit", "-q", "-m", "release");
  git(maker, dir, "push", "-q", "origin", "main");
  const signWith = (key: string) => ["-c", "gpg.format=ssh", "-c", `user.signingkey=${key}`];
  const tagArgs: Readonly<Record<TagSetup["kind"], ReadonlyArray<string>>> = {
    signed: [...signWith(release), "tag", "-s", TAG, "-m", "release"],
    foreign: [...signWith(foreign), "tag", "-s", TAG, "-m", "release"],
    unsigned: ["tag", "-a", TAG, "-m", "release"],
    lightweight: ["tag", TAG],
  };
  git(maker, dir, ...tagArgs[setup.kind]);
  git(maker, dir, "push", "-q", "origin", `refs/tags/${TAG}`);
  const tagged = git(maker, dir, "rev-parse", "HEAD");
  if (setup.stale === true) {
    write(join(maker, "later.txt"), "later\n");
    git(maker, dir, "add", ".");
    git(maker, dir, "commit", "-q", "-m", "later");
    git(maker, dir, "push", "-q", "origin", "main");
  }
  git(dir, dir, "clone", "-q", origin, work);
  const runner = join(dir, "runner");
  mkdirSync(runner);
  const output = join(dir, "github-output.txt");
  writeFileSync(output, "");
  const scriptFile = join(dir, "verify-tag.sh");
  writeFileSync(scriptFile, script);
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", scriptFile], {
    cwd: work,
    encoding: "utf8",
    env: { ...gitEnv(dir), GITHUB_REF_NAME: TAG, RUNNER_TEMP: runner, GITHUB_OUTPUT: output },
  });
  return { status: result.status, stderr: result.stderr, output: readText(output), tagged };
};

describe("release.yml", () => {
  inTemp("accepts an SSH-signed annotated tag on main and names its commit and version", (dir) => {
    const result = verifyTag(dir, { kind: "signed" });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(result.output.trim().split("\n"), [
      `commit-sha=${result.tagged}`,
      `version=${RELEASE_VERSION}`,
    ]);
  });

  const REFUSED: ReadonlyArray<readonly [string, TagSetup, string]> = [
    ["a lightweight tag", { kind: "lightweight" }, "annotated"],
    ["an annotated tag with no signature", { kind: "unsigned" }, ""],
    ["a tag signed by a key that is not allowed", { kind: "foreign" }, ""],
    ["a signed tag that no longer names main", { kind: "signed", stale: true }, "protected main"],
  ];
  for (const [name, setup, message] of REFUSED) {
    inTemp(`refuses ${name}`, (dir) => {
      const result = verifyTag(dir, setup);
      assert.notStrictEqual(result.status, 0);
      assert.include(result.stderr, message);
      assert.strictEqual(result.output, "", "a refused tag writes no outputs");
    });
  }

  quiet("keeps one dedicated SSH key in the allowed signers file", () => {
    const lines = readText(SIGNERS_FILE)
      .split("\n")
      .filter((line) => line !== "");
    assert.strictEqual(lines.length, 1);
    const [principal, keyType, publicKey] = (lines[0] ?? "").split(/\s+/);
    assert.strictEqual(principal, "taildoc-release");
    assert.strictEqual(keyType, "ssh-ed25519");
    assert.isTrue((publicKey ?? "").startsWith("AAAA"));
  });

  quiet("runs on version tags only and grants nothing at the top", () => {
    assert.deepStrictEqual(RELEASE.on, { push: { tags: ["v*"] } });
    assert.notProperty(RELEASE, "permissions");
  });

  quiet("verifies the tag read-only and from protected main", () => {
    const verify = job(RELEASE, "verify-tag");
    assert.deepStrictEqual(verify.permissions, { contents: "read" });
    assert.strictEqual(stepUsing(verify, "actions/checkout").with?.["ref"], "main");
    assert.deepStrictEqual(Object.keys(verify.outputs ?? {}).sort(), ["commit-sha", "version"]);
  });

  quiet("runs the same quality workflow before it publishes anything", () => {
    assert.deepStrictEqual(needs(job(RELEASE, "quality")), ["verify-tag"]);
    assert.strictEqual(job(RELEASE, "quality").uses, "./.github/workflows/ci.yml");
    assert.deepStrictEqual([...needs(job(RELEASE, "release"))].sort(), ["quality", "verify-tag"]);
    for (const name of ["build-packages", "publish-pypi", "publish-npm"]) {
      assert.include(needs(job(RELEASE, name)), "verify-tag", name);
      assert.include(needs(job(RELEASE, name)), "quality", name);
    }
  });

  quiet("builds nothing, and builds no image, before the tag check", () => {
    for (const [name, j] of Object.entries(RELEASE.jobs)) {
      const builds =
        commands(j).includes("docker build") || commands(j).includes("python -m build");
      assert.isTrue(
        !builds || needs(j).includes("verify-tag"),
        `${name} builds before the tag check`,
      );
    }
  });

  quiet("builds the archive from the verified commit, attests it, then uploads it", () => {
    const release = job(RELEASE, "release");
    const verify = job(RELEASE, "verify-tag");
    assert.deepStrictEqual(release.permissions, {
      contents: "write",
      "id-token": "write",
      attestations: "write",
    });
    assert.notProperty(verify.permissions ?? {}, "id-token");
    assert.notProperty(verify.permissions ?? {}, "attestations");
    assert.strictEqual(
      stepUsing(release, "actions/checkout").with?.["ref"],
      "${{ needs.verify-tag.outputs.commit-sha }}",
    );
    const build = stepNamed(release, "Build release assets");
    assert.strictEqual(build.env?.["RELEASE_COMMIT"], "${{ needs.verify-tag.outputs.commit-sha }}");
    assert.include(build.run ?? "", "git archive --format=tar.gz");
    assert.include(build.run ?? "", '"$RELEASE_COMMIT"');
    const attest = stepUsing(release, "actions/attest-build-provenance");
    assert.include(
      attest.with?.["subject-path"] ?? "",
      "pressbed-${{ needs.verify-tag.outputs.version }}.tar.gz",
    );
    assert.include(
      attest.with?.["subject-path"] ?? "",
      "pressbed-${{ needs.verify-tag.outputs.version }}.tar.gz.sha256",
    );
    const archive = indexWhere(release, (s) =>
      (s.run ?? "").includes("git archive --format=tar.gz"),
    );
    const attested = indexWhere(release, (s) =>
      (s.uses ?? "").startsWith("actions/attest-build-provenance@"),
    );
    const upload = indexWhere(release, (s) =>
      (s.run ?? "").includes('gh release create "$GITHUB_REF_NAME"'),
    );
    assert.isTrue(
      archive >= 0 && archive < attested && attested < upload,
      `${archive} < ${attested} < ${upload}`,
    );
    assert.include(commands(release), "--verify-tag");
    assert.include(commands(release), "--draft");
  });

  quiet("gates the package jobs on the repository and publishes with OIDC", () => {
    for (const name of ["build-packages", "publish-pypi", "publish-npm"]) {
      assert.strictEqual(
        job(RELEASE, name).if,
        "github.repository == 'justcarlson/pressbed'",
        name,
      );
    }
    for (const name of ["publish-pypi", "publish-npm"]) {
      assert.strictEqual(job(RELEASE, name).permissions?.["id-token"], "write", name);
      assert.include(needs(job(RELEASE, name)), "build-packages", name);
    }
    assert.notProperty(
      stepUsing(job(RELEASE, "publish-npm"), "actions/setup-node").with ?? {},
      "registry-url",
    );
  });

  quiet("builds the standalone npm command before it publishes", () => {
    const publish = job(RELEASE, "publish-npm");
    const build = indexWhere(publish, (s) => (s.run ?? "").includes("pnpm run build:cli"));
    const upload = indexWhere(publish, (s) => (s.run ?? "").includes("npm publish"));
    assert.isAtLeast(build, 0);
    assert.isBelow(build, upload);
    assert.include(commands(publish), "pnpm install --frozen-lockfile");
  });
});

// ---------------------------------------------------------------------------------------------
// container.yml
// ---------------------------------------------------------------------------------------------

/**
 * Run the "Check the tag matches the package version" step. The folder holds a `pyproject.toml`
 * and a `package.json` that both carry `version`, so the step can read either one.
 */
const versionCheck = (dir: string, tag: string, version: string) => {
  const step = stepNamed(job(CONTAINER, "publish"), "Check the tag matches the package version");
  assert.notStrictEqual(
    step.run,
    undefined,
    "the container workflow checks the tag against a version",
  );
  write(join(dir, "pyproject.toml"), `[project]\nname = "pressbed"\nversion = "${version}"\n`);
  write(join(dir, "package.json"), `{"name":"pressbed","version":"${version}"}\n`);
  const scriptFile = join(dir, "version-check.sh");
  writeFileSync(scriptFile, step.run ?? "");
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", scriptFile], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH, HOME: dir, GITHUB_REF_NAME: tag },
  });
};

describe("container.yml", () => {
  inTemp("accepts a release tag that matches the package version", (dir) => {
    const result = versionCheck(dir, "v2.4.6", "2.4.6");
    assert.strictEqual(result.status, 0, result.stderr);
  });

  inTemp("refuses a release tag that differs from the package version", (dir) => {
    assert.notStrictEqual(versionCheck(dir, "v2.4.7", "2.4.6").status, 0);
  });

  quiet("runs the version check for release tags only", () => {
    const step = stepNamed(job(CONTAINER, "publish"), "Check the tag matches the package version");
    assert.strictEqual(step.if, "startsWith(github.ref, 'refs/tags/v')");
  });

  quiet("publishes only from the Pressbed repositories, with the narrowest grants", () => {
    const publish = job(CONTAINER, "publish");
    assert.strictEqual(
      publish.if,
      "github.repository == 'justcarlson/pressbed' || github.repository == 'justcarlson/taildoc'",
    );
    assert.deepStrictEqual(CONTAINER.permissions, { contents: "read" });
    assert.deepStrictEqual(publish.permissions, {
      contents: "read",
      packages: "write",
      "id-token": "write",
      attestations: "write",
    });
  });
});

describe("every workflow", () => {
  for (const [file, wf] of WORKFLOW_FILES) {
    quiet(`${file} pins every action to a full commit`, () => {
      for (const [name, j] of Object.entries(wf.jobs)) {
        for (const step of steps(j)) {
          assert.isTrue(
            step.uses === undefined || PINNED_ACTION.test(step.uses),
            `${file} ${name}: ${step.uses}`,
          );
        }
      }
    });
  }
});
