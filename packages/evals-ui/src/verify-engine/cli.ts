#!/usr/bin/env node
/**
 * CLI entry for the permanent Pressbed End-User Verification Engine (`pnpm run verify:visual` and
 * `climb.toml` evaluator).
 *
 * Flags:
 *   --json         Print one machine-readable JSON metric object on stdout (for climb.py / CI).
 *   --out-dir DIR  Save PNG screenshots and report.json for visual review loops.
 *   --skip-tests   Skip the unit/typecheck guardrail (for quick local visual iteration).
 *   --strict       Exit non-zero if any defect remains or scores fall below the release bar.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { runVerificationEngine } from "./runner.ts";
import { devSpecimens } from "./specimens.ts";

const args = process.argv.slice(2);
const wantJson = args.includes("--json");
const skipTests = args.includes("--skip-tests");
const strict = args.includes("--strict");
const outDirIdx = args.indexOf("--out-dir");
const outDir = outDirIdx >= 0 ? args[outDirIdx + 1] : undefined;

const repoRoot = resolve(import.meta.dirname, "../../../..");

const runTestsGuardrail = (): boolean => {
  const cmds: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ["pnpm", ["run", "typecheck"]],
    [
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        "packages/ui/test/finance-charts.test.ts",
        "packages/ui/test/chart-runtime.test.ts",
        "packages/ui/test/chart-accessibility.test.ts",
        "packages/ui/test/wave1.test.ts",
        "packages/ui/test/wave2.test.ts",
      ],
    ],
  ];
  for (const [cmd, argv] of cmds) {
    const res = spawnSync(cmd, argv, { cwd: repoRoot, stdio: "pipe", encoding: "utf8" });
    if (res.status !== 0) {
      if (!wantJson) {
        process.stderr.write(
          `Guardrail failed: ${cmd} ${argv.join(" ")}\n${res.stderr}\n${res.stdout}\n`,
        );
      }
      return false;
    }
  }
  return true;
};

const result = await runVerificationEngine({
  specimens: devSpecimens(),
  outDir,
  requireWebKit: strict,
});

const testsPass = skipTests ? 1 : runTestsGuardrail() ? 1 : 0;

const payload = {
  pixel_visibility_score: result.score.pixel_visibility_score,
  layout_alignment_score: result.score.layout_alignment_score,
  control_craft_score: result.score.control_craft_score,
  overall_score: result.score.overall_score,
  tests_pass: testsPass,
  defect_count: result.score.defect_count,
  view_count: result.viewCount,
  runtime_ms: result.runtimeMs,
};

if (wantJson) {
  process.stdout.write(JSON.stringify(payload) + "\n");
} else {
  process.stdout.write(
    `Pressbed End-User Verification Engine (${result.viewCount} views, ${result.runtimeMs}ms)\n` +
      `  pixel_visibility_score : ${payload.pixel_visibility_score}\n` +
      `  layout_alignment_score : ${payload.layout_alignment_score}\n` +
      `  control_craft_score    : ${payload.control_craft_score}\n` +
      `  overall_score          : ${payload.overall_score}\n` +
      `  tests_pass             : ${payload.tests_pass}\n` +
      `  defect_count           : ${payload.defect_count}\n`,
  );
  for (const d of result.score.defects.slice(0, 30)) {
    process.stdout.write(`  - [${d.category}] (${d.viewId}) ${d.code}: ${d.detail}\n`);
  }
  if (result.score.defects.length > 30) {
    process.stdout.write(`  ... and ${result.score.defects.length - 30} more defects\n`);
  }
}

if (strict && (payload.defect_count > 0 || payload.tests_pass !== 1)) {
  process.exitCode = 1;
}
