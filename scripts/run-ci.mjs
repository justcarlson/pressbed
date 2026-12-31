import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATIC_CHECKS = ["check:mcp", "check:guidance", "format:check", "lint", "knip", "typecheck"];
const TEST_RESULTS = join(ROOT, "test-results");
const CACHE = join(ROOT, ".cache");
const FAST_REPORT = join(CACHE, "check-fast-junit.xml");
const FAST_CONFIG = join(CACHE, "vitest.fast.config.mjs");
const FAST_SINCE = "origin/main";
const SOURCE_PREFIXES = ["packages/", "scripts/"];
const PARALLEL_MIN_CORES = 16;
const LANES = [
  { project: "unit", workers: "4", report: "vitest-unit.xml" },
  { project: "browser", workers: "2", report: "vitest-browser.xml" },
  { project: "browser-audit", workers: "2", report: "vitest-browser-audit.xml" },
  { project: "browser-realtime", workers: "1", report: "vitest-browser-realtime.xml" },
];

const run = (command, args, options = {}) =>
  new Promise((resolve) => {
    const started = Date.now();
    const capture = options.capture === true;
    const child = spawn(command, args, {
      cwd: ROOT,
      env: { ...process.env, ...options.env },
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      shell: process.platform === "win32",
    });
    let stdout = "";
    let stderr = "";
    if (capture) {
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
    }
    child.on("error", () =>
      resolve({
        code: 1,
        ms: Date.now() - started,
        stdout,
        stderr: "Failed to start process",
      }),
    );
    child.on("close", (code) =>
      resolve({ code: code ?? 1, ms: Date.now() - started, stdout, stderr }),
    );
  });

const seconds = (ms) => (ms / 1000).toFixed(2);

const printResult = (name, result) => {
  const tag = result.code === 0 ? "PASS" : "FAIL";
  const header = `\n=== ${name} ${tag} (${seconds(result.ms)}s) ===\n`;
  const body = [result.stdout, result.stderr]
    .filter((text) => text.trim() !== "")
    .map((text) => (text.endsWith("\n") ? text : text + "\n"))
    .join("");
  process.stdout.write(header + body);
};

const runStaticChecks = async () => {
  const started = Date.now();
  const results = await Promise.all(
    STATIC_CHECKS.map(async (name) => ({
      name,
      ...(await run("pnpm", ["run", name], { capture: true })),
    })),
  );
  for (const result of results) printResult(result.name, result);
  const failed = results.filter((result) => result.code !== 0);
  if (failed.length > 0) {
    console.error(`\nStatic checks failed: ${failed.map((result) => result.name).join(", ")}`);
    return false;
  }
  console.log(`\nStatic checks passed (${seconds(Date.now() - started)}s, parallel).`);
  return true;
};

const countPassed = (xml) => {
  const cases = [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)];
  return cases.filter((match) => !/<(?:failure|error|skipped)\b/.test(match[2] ?? "")).length;
};

const changedFiles = async () => {
  const diff = await run(
    "git",
    ["diff", "--name-only", "--diff-filter=ACMRDTUXB", FAST_SINCE, "--"],
    { capture: true },
  );
  if (diff.code !== 0) {
    console.error(`Cannot compare changes with ${FAST_SINCE}: ${diff.stderr.trim()}`);
    return null;
  }
  const untracked = await run("git", ["ls-files", "--others", "--exclude-standard"], {
    capture: true,
  });
  if (untracked.code !== 0) {
    console.error(`Cannot list untracked files: ${untracked.stderr.trim()}`);
    return null;
  }
  return [...diff.stdout.split("\n"), ...untracked.stdout.split("\n")]
    .map((file) => file.trim())
    .filter((file) => file !== "");
};

const runAffectedTests = async () => {
  mkdirSync(CACHE, { recursive: true });
  rmSync(FAST_REPORT, { force: true });
  // A manifest edit should not rerun the full suite in the fast inner loop.
  // The full check still covers config and package changes.
  writeFileSync(
    FAST_CONFIG,
    'import base from "../vitest.config.ts";\n' +
      "export default { ...base, test: { ...base.test, forceRerunTriggers: [] } };\n",
  );
  const files = await changedFiles();
  if (files === null) return 1;
  const sourceChanges = files.filter((file) =>
    SOURCE_PREFIXES.some((prefix) => file.startsWith(prefix)),
  );

  const result = await run(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "--changed",
      FAST_SINCE,
      "--config",
      FAST_CONFIG,
      "--reporter=default",
      "--reporter=junit",
      `--outputFile.junit=${FAST_REPORT}`,
    ],
    { capture: true },
  );
  printResult("vitest --changed " + FAST_SINCE, result);
  if (result.code !== 0) return result.code;

  const passed = existsSync(FAST_REPORT) ? countPassed(readFileSync(FAST_REPORT, "utf8")) : 0;
  if (sourceChanges.length > 0 && passed === 0) {
    console.error(
      `\nZero-work guard failed: ${sourceChanges.length} changed source file(s) ` +
        `under ${SOURCE_PREFIXES.join(" or ")} but 0 tests passed.`,
    );
    console.error(`Changed source files:\n${sourceChanges.map((file) => `  ${file}`).join("\n")}`);
    return 1;
  }
  if (passed === 0) {
    console.log(
      `\nNo affected tests passed; no source changes under ${SOURCE_PREFIXES.join(" or ")}.`,
    );
  } else {
    console.log(`\n${passed} affected test(s) passed.`);
  }
  return 0;
};

const mergeJunit = (reports, target) => {
  const totals = { tests: 0, failures: 0, errors: 0, skipped: 0, time: 0 };
  const suites = [];
  for (const report of reports) {
    if (!existsSync(report)) continue;
    const xml = readFileSync(report, "utf8");
    const root = /<testsuites\b([^>]*)>/.exec(xml)?.[1] ?? "";
    for (const key of Object.keys(totals)) {
      const value = new RegExp(`\\b${key}="([0-9.]+)"`).exec(root)?.[1];
      totals[key] += value === undefined ? 0 : Number(value);
    }
    suites.push(...(xml.match(/<testsuite\b[\s\S]*?<\/testsuite>/g) ?? []));
  }
  const attributes = Object.entries(totals)
    .map(([key, value]) => `${key}="${key === "time" ? value : Math.round(value)}"`)
    .join(" ");
  writeFileSync(
    target,
    `<?xml version="1.0" encoding="UTF-8" ?>\n` +
      `<testsuites name="vitest tests" ${attributes}>\n` +
      `${suites.join("\n")}\n` +
      `</testsuites>\n`,
  );
};

const runFullTests = async () => {
  mkdirSync(TEST_RESULTS, { recursive: true });
  rmSync(join(TEST_RESULTS, "vitest.xml"), { force: true });
  for (const lane of LANES) rmSync(join(TEST_RESULTS, lane.report), { force: true });

  if (availableParallelism() < PARALLEL_MIN_CORES) {
    const result = await run("pnpm", [
      "exec",
      "vitest",
      "run",
      "--reporter=default",
      "--reporter=junit",
      "--outputFile.junit=test-results/vitest.xml",
    ]);
    return result.code;
  }

  const started = Date.now();
  const results = await Promise.all(
    LANES.map(async (lane) => {
      const result = await run(
        "pnpm",
        [
          "exec",
          "vitest",
          "run",
          "--project",
          lane.project,
          "--reporter=default",
          "--reporter=junit",
          `--outputFile.junit=${join("test-results", lane.report)}`,
        ],
        { capture: true, env: { VITEST_MAX_WORKERS: lane.workers } },
      );
      printResult(`vitest ${lane.project}`, result);
      return result;
    }),
  );
  mergeJunit(
    LANES.map((lane) => join(TEST_RESULTS, lane.report)),
    join(TEST_RESULTS, "vitest.xml"),
  );
  const failed = results.filter((result) => result.code !== 0);
  if (failed.length > 0) {
    console.error(`\nTest lanes failed: ${failed.length}`);
    return 1;
  }
  console.log(`\nAll test lanes passed (${seconds(Date.now() - started)}s, parallel).`);
  return 0;
};

const mode = process.argv[2] ?? "";
let code = 0;
if (mode === "--tests") {
  code = await runFullTests();
} else if (mode === "--fast") {
  code = (await runStaticChecks()) ? await runAffectedTests() : 1;
} else {
  code = (await runStaticChecks()) ? await runFullTests() : 1;
}
process.exit(code);
